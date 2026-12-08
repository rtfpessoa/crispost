/// <reference types="vitest/config" />
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { META_CSP, SECURITY_HEADERS, SW_HEADERS } from './security-headers.ts';

/** Emit dist/_headers so static hosts (Netlify, Cloudflare Pages) send the same headers. */
function headersFile(): Plugin {
  let outDir = 'dist';
  return {
    name: 'security-headers-file',
    apply: 'build',
    configResolved(c) {
      outDir = resolve(c.root, c.build.outDir);
    },
    closeBundle() {
      const lines = ['/*', ...Object.entries(SECURITY_HEADERS).map(([k, v]) => `  ${k}: ${v}`), ''];
      writeFileSync(resolve(outDir, '_headers'), lines.join('\n'));
    },
  };
}

/**
 * Hosts that can't send headers (GitHub Pages):
 *  - dist/sw.js adds every security header, COOP/COEP included, to same-origin responses
 *    (src/headers-sw.js; registered by main.ts only when the page isn't cross-origin isolated);
 *  - the CSP also goes in a <meta> tag, so even the very first load, before the service worker
 *    runs, is locked down. Where the host does send the headers, both apply and the stricter wins.
 */
function headersForStaticHosts(): Plugin {
  return {
    name: 'headers-for-static-hosts',
    apply: 'build',
    transformIndexHtml() {
      return [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: META_CSP }, injectTo: 'head-prepend' }];
    },
    generateBundle() {
      const src = readFileSync(resolve('src/headers-sw.js'), 'utf8');
      if (!src.includes('__SECURITY_HEADERS__')) throw new Error('headers-sw.js: placeholder missing');
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: src.replace('__SECURITY_HEADERS__', JSON.stringify(SW_HEADERS, null, 2)) });
    },
  };
}

/**
 * Self-host wasm-vips (libvips → WebAssembly) at /vips/<version>/, unmodified, same-origin.
 * It is loaded at runtime by the worker instead of being bundled, because its pthread
 * workers re-import the very same module file.
 */
const VIPS_DIR = resolve('node_modules/wasm-vips/lib');
const VIPS_FILES = ['vips-es6.js', 'vips.wasm', 'vips-heif.wasm', 'vips-jxl.wasm'];
const VIPS_VERSION: string = JSON.parse(readFileSync(resolve('node_modules/wasm-vips/package.json'), 'utf8')).version;

function wasmVipsAssets(): Plugin {
  return {
    name: 'wasm-vips-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const m = /^\/vips\/([^/]+)\/([\w.-]+)$/.exec(req.url ?? '');
        if (!m || m[1] !== VIPS_VERSION || !VIPS_FILES.includes(m[2])) return next();
        res.setHeader('Content-Type', m[2].endsWith('.js') ? 'text/javascript' : 'application/wasm');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.end(readFileSync(join(VIPS_DIR, m[2])));
      });
    },
    generateBundle() {
      for (const f of VIPS_FILES) {
        this.emitFile({ type: 'asset', fileName: `vips/${VIPS_VERSION}/${f}`, source: readFileSync(join(VIPS_DIR, f)) });
      }
    },
  };
}

export default defineConfig({
  // GitHub Pages serves project sites from /<repo>/: the Pages workflow sets BASE_PATH.
  base: process.env.BASE_PATH ?? '/',
  define: { __VIPS_VERSION__: JSON.stringify(VIPS_VERSION) },
  build: {
    target: 'es2022',
    sourcemap: false,
    assetsInlineLimit: 0, // never inline .wasm as data: URLs (CSP forbids data:)
  },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['wasm-vips'] },
  // Dev server can't use the strict CSP (Vite injects inline HMR code); preview uses the real one.
  // COOP/COEP are required everywhere: wasm-vips needs SharedArrayBuffer (threads).
  server: {
    headers: {
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  preview: { headers: SECURITY_HEADERS },
  plugins: [headersFile(), headersForStaticHosts(), wasmVipsAssets()],
  // Files run one at a time: each loads its own multi-threaded wasm-vips, and running them
  // side by side occasionally exhausted wasm memory on small machines.
  test: { pool: 'forks', fileParallelism: false, testTimeout: 60_000 },
});

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { SECURITY_HEADERS } from './security-headers.ts';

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

export default defineConfig({
  build: {
    target: 'es2022',
    sourcemap: false,
    assetsInlineLimit: 0, // never inline .wasm as data: URLs (CSP forbids data:)
  },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@jsquash/jpeg', '@jsquash/resize', 'libheif-js'] },
  // Dev server can't use the strict CSP (Vite injects inline HMR code); preview uses the real one.
  server: { headers: { 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Opener-Policy': 'same-origin' } },
  preview: { headers: SECURITY_HEADERS },
  plugins: [headersFile()],
});

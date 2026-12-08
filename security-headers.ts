/**
 * Single source of truth for the HTTP security headers.
 * Used by `vite preview`, written to dist/_headers (Netlify / Cloudflare Pages format), added by
 * dist/sw.js on hosts that can't send headers (GitHub Pages), and (CSP only) put in a <meta> tag.
 */
export const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'", // WASM (libvips); no inline scripts, no JS eval
  "worker-src 'self'",
  "connect-src 'self'", // .wasm files are fetched from our own origin only
  "img-src 'self' blob:",
  "style-src 'self'",
  "font-src 'none'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "require-trusted-types-for 'script'",
  // crispost-worker: our worker + service worker URLs; default: same-origin-only policy for
  // wasm-vips' thread workers
  "trusted-types crispost-worker default",
  'upgrade-insecure-requests',
].join('; ');

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CSP,
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy':
    'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), midi=(), display-capture=()',
  'Strict-Transport-Security': 'max-age=63072000', // no includeSubDomains: don't affect sibling subdomains
};

/** The CSP for a <meta> tag: browsers ignore frame-ancestors there (and warn), so it's left out. */
export const META_CSP = CSP.split('; ')
  .filter((d) => !d.startsWith('frame-ancestors'))
  .join('; ');

/** Headers the service worker adds on hosts that can't set them. HSTS only means anything from the server. */
export const SW_HEADERS: Record<string, string> = Object.fromEntries(
  Object.entries(SECURITY_HEADERS).filter(([k]) => k !== 'Strict-Transport-Security'),
);

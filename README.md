# InstaPrep

Get photos ready for Instagram at the highest quality it accepts. Everything runs **in the browser**: photos are never uploaded, and there is no server to attack.

- Input: JPEG, PNG, WebP, AVIF, HEIC/HEIF (iPhone), GIF (first frame), BMP. Upload one file, many files, or `.zip` archives.
- Output: sRGB progressive JPEG from MozJPEG, at the exact Instagram dimensions, with all metadata removed.
- Presets:
  - **Story, Reel and Reel cover at 9:16 (the default)**
  - Feed, keeping the photo's own ratio (clamped to what Instagram accepts)
  - Feed 3:4, 4:5, 1:1 and 1.91:1
- Fit modes:
  - **Pad**: no cropping. The padding can be white, black, a custom colour or a blurred copy of the photo.
  - **Crop**: you choose the anchor (top/left, centre, bottom/right).
  - Either mode can add an optional uniform border.
- Carousel mode gives every slide the first slide's shape. Instagram does this anyway, so you choose the shape instead of Instagram.
- Previews show overlays for the 3:4 profile-grid crop and the Story/Reel UI safe zones.

```bash
npm ci
npm run dev        # development (relaxed CSP so hot reload works)
npm test           # unit tests (layout maths, sniffing, names, zip-bomb guards)
npm run build      # typecheck + production build → dist/ (+ dist/_headers)
npm run preview    # serve dist/ with the real production security headers
```

Deploy `dist/` to any static host. The build writes the security headers to `dist/_headers` (Netlify / Cloudflare Pages format). On other hosts, copy them from `security-headers.ts`.

---

## Research summary: what Instagram accepts (Dec 2026)

| Use | Ratio | Output size | Source / notes |
|---|---|---|---|
| Feed, tall portrait | 3:4 | 1080×1440 / **1440×1920** | Profile grid tiles are 3:4 since Jan 2025, and the app accepts 3:4 since 2025. The Meta API and ads still stop at 4:5. |
| Feed, portrait | 4:5 | 1080×1350 / 1440×1800 | The classic tallest ratio. Use it for ads, boosted posts and scheduling tools. |
| Feed, square | 1:1 | 1080×1080 / 1440×1440 | |
| Feed, landscape | 1.91:1 | 1080×565 / 1440×754 | The widest ratio allowed. It shows small in the feed and is heavily cropped on the grid. |
| Story / Reel / Reel cover | 9:16 | 1080×1920 | Keep text clear of the top ~14% and bottom ~35% (UI overlays). |

From Meta's official [IG User Media reference](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media) and the [Content Publishing guide](https://developers.facebook.com/docs/instagram-platform/content-publishing/):

- Format: **JPEG** is the only image format supported ("extended JPEG formats such as MPO and JPS are not supported").
- File size: **8 MB maximum**.
- Width: **320 px minimum** (smaller images are scaled up) and **1440 px maximum** (larger images are scaled down).
- Aspect ratio: within 4:5 … 1.91:1 for the API. The app also takes 3:4.
- Colour: **sRGB**. Other colour spaces get converted.
- Carousels: up to **20** items, all cropped to the first item's ratio.

The older Help Centre text still says photos are "reduced to 1080 px wide". So 1440 is the documented maximum, but the app may still display 1080. The UI offers both and defaults to 1440.

**Why JPEG?** Instagram re-encodes every upload. A high-quality JPEG at the exact final size gives its encoder the cleanest input. PNG, HEIC and WebP gain nothing, and some are rejected outright.

**What about JPEG XL, AVIF, WebP or HEIC as the output?** Meta's publishing API accepts JPEG only. The app may take PNG or HEIC from your camera roll, but it converts them to JPEG and then re-compresses that JPEG on its servers. Nothing official says Instagram accepts JPEG XL at all. Even if it did, it would be re-encoded the same way, so a newer format can't make what your followers see any better. The upload just risks being rejected or converted badly. JPEG XL is still worth accepting as an *input* for people whose cameras or editors produce it (not yet implemented).

The one format feature Instagram does use beyond plain JPEG is **Ultra HDR**: a JPEG with an HDR gain map, shown on HDR-capable phones. This app outputs SDR and drops gain maps (see limitations).

**Why resize ourselves?** Instagram's server-side resize plus heavy re-compression is where most quality is lost. By uploading at exactly the target size, Instagram only has to re-compress, not resample.

### Quality pipeline

1. **Decode** with the browser's own codecs (`createImageBitmap`):
   - EXIF orientation is applied.
   - Embedded ICC profiles (Display P3, Adobe RGB) are converted to sRGB.
   - Outside Safari, HEIC goes through libheif (WASM), which is lazy-loaded only when a HEIC actually needs it.
2. **Crop/pad** maths in integer source pixels (`src/layout.ts`). Transparency is flattened onto the background colour.
3. **Resample** with **Magic Kernel Sharp 2021**, the resampler Facebook/Instagram itself uses. Lanczos3 in linear light is offered as an alternative.
4. **Encode** with **MozJPEG**:
   - Quality 92 by default
   - Progressive, with optimised Huffman tables and trellis quantisation
   - **4:4:4 chroma**, so colour detail survives Instagram's own 4:2:0 re-encode better
   - If a file would exceed 8 MB, quality drops in steps until it fits.
5. **No metadata** is written: no EXIF, no GPS location, no camera serial and no ICC profile. An untagged JPEG is treated as sRGB.

### Libraries chosen (all self-hosted, pinned to exact versions)

| Need | Library | Why |
|---|---|---|
| Resize | [`@jsquash/resize`](https://github.com/jamsinclair/jSquash) (Apache-2.0) | Squoosh's WASM resizers, including Magic Kernel Sharp and linear-light Lanczos. Runs in our own worker, with no blob: workers. |
| JPEG encode | [`@jsquash/jpeg`](https://github.com/jamsinclair/jSquash) (Apache-2.0) | MozJPEG compiled to WASM. Better quality per byte than `canvas.toBlob`, and it allows 4:4:4. |
| HEIC | [`libheif-js`](https://github.com/catdad-experiments/libheif-js) (LGPL-3.0) | Includes the libde265 HEVC decoder and needs no `eval`. `heic-to` was rejected because it spawns a worker from a blob string, which would need `worker-src blob:`. |
| Zip in/out | [`fflate`](https://github.com/101arrowz/fflate) (MIT) | Small, fast, and streams, so we can count inflated bytes ourselves. |

Rejected alternatives:
- **pica**: good, but it builds its workers from `blob:` URLs, which weakens the CSP.
- **Server-side sharp/libvips**: excellent quality, but it means uploading private photos and running a server that parses hostile files.
- **ImageMagick-WASM**: large, with a big attack surface.

Similar open-source projects reviewed: [d4mr/bother](https://github.com/d4mr/bother) (browser batch padding), [patrickxchong/InstaSquare](https://www.github.com/patrickxchong/InstaSquare), [artifactdev/InstaCrop](https://github.com/artifactdev/InstaCrop). None of them combines correct Instagram ratios, 1440 output, high-quality resampling, MozJPEG, HEIC and safe zip handling.

---

## Security model

**Architecture is the main control.** Files are processed on the user's own device, inside the browser sandbox. There is no upload endpoint, no server-side parsing, no database and no third-party scripts, analytics or CDNs.

| Threat | Mitigation |
|---|---|
| Files disguised as images (SVG with script, HTML, PDF…) | Types are identified by **magic bytes**, never by extension or MIME type. An allow-list of raster formats is enforced, so SVG is never accepted. Results are shown only as `blob:` JPEGs we produced ourselves. |
| Decompression bombs (tiny file, huge pixel count) | Width and height are read from the **file header before decoding** (JPEG SOF, PNG IHDR, GIF, WebP VP8/VP8L/VP8X, BMP, HEIF/AVIF `ispe`). Anything over **100 MP** or wider/taller than 30,000 px is rejected. The check runs again after decoding. |
| Zip bombs | Inflated bytes are **counted while inflating**; declared sizes are never trusted. Caps: 150 MiB per entry, 1.5 GiB per batch (shared across all zips), 100:1 compression ratio and 2000 entries. Input is fed in 16 KiB slices, so one callback can allocate at most ~16 MiB before a guard fires. Tests cover zips that lie about their sizes. |
| Zip slip / path traversal | Nothing is written to a file system. Entry names are only displayed (via `textContent`) and turned into output names by an allow-list sanitiser (`src/names.ts`), with deduplication. |
| Nested zips, encrypted or exotic entries | Zips inside zips are not opened. Only STORE and DEFLATE entries are accepted. Junk such as `__MACOSX`, AppleDouble files, `.DS_Store` and `Thumbs.db` is skipped. |
| XSS via file names or metadata | No `innerHTML` anywhere: all DOM is built with `textContent` and attributes. The CSP has **Trusted Types** turned on (`require-trusted-types-for 'script'`), with a single policy that only allows same-origin worker URLs. |
| Codec exploits (memory bugs in decoders) | Decoding happens in **dedicated Web Workers**, using the browser's hardened codecs or memory-safe WASM sandboxes. A crashed or hung worker is terminated and replaced, with a 120 s watchdog. |
| Privacy leaks in output | All EXIF, GPS, XMP and maker notes are dropped because the image is re-encoded from pixels. |
| Supply chain | 4 runtime dependencies, pinned to exact versions with a lockfile, all bundled and self-hosted. `npm audit` was clean at build time. |
| Clickjacking, framing, cross-origin leaks | `frame-ancestors 'none'`, `X-Frame-Options: DENY`, COOP/COEP/CORP same-origin, `Referrer-Policy: no-referrer`, and a restrictive `Permissions-Policy`. |

Content-Security-Policy (production):

```
default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self';
img-src 'self' blob:; style-src 'self'; font-src 'none'; manifest-src 'self'; base-uri 'none';
form-action 'none'; frame-ancestors 'none'; object-src 'none';
require-trusted-types-for 'script'; trusted-types insta-prep-worker; upgrade-insecure-requests
```

`'wasm-unsafe-eval'` is the narrowest permission that lets WebAssembly codecs compile. It does not allow JavaScript `eval`.

## Testing

- `npm test`: unit tests covering layout, header sniffing, name sanitisation and the zip guards (including a zip bomb that lies about its size).
- `e2e/`:
  - `make-fixtures.py` generates real and hostile fixtures:
    - an EXIF-rotated JPEG with GPS data
    - HEIC, AVIF, WebP and transparent PNG files
    - an SVG renamed to `.jpg`
    - a 400 MP header-only PNG
    - a 300 MB zip bomb
    - a zip with traversal names, HTML in a file name and a nested zip
  - `smoke.cjs` and `modes.cjs` drive the production build in Chromium under the real CSP. They check output dimensions, progressive encoding, 4:4:4 sampling, the absence of EXIF/ICC, and that nothing logs a CSP violation or console error.

## Known limitations / ideas

- **Video** (Reels) isn't converted. A future version could use ffmpeg.wasm or WebCodecs for H.264 1080×1920 at 30 fps.
- HEIC decoded by libheif (Chrome/Firefox) ignores the Display-P3 profile, so colours are slightly less saturated. Safari decodes it natively and colour-correct. A notice is shown when this happens.
- Animated GIF/WebP: only the first frame is used.
- **Ultra HDR gain maps are dropped**, so output is SDR. Keeping HDR would mean resizing the gain map alongside the image and re-attaching it (ISO 21496-1 / Ultra HDR JPEG).
- **JPEG XL input** isn't supported yet. It could be added with native decoding (Safari, recent Chrome) plus a `@jsquash/jxl` WASM fallback.
- TIFF and camera RAW aren't supported, because browsers can't decode them natively. Export to JPEG first.
- Possible additions:
  - "Split panorama into carousel" (seamless swipe)
  - A per-photo manual crop/focal point
  - A PWA/offline install

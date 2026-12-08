# InstaPrep

Get photos ready for Instagram at the highest quality it accepts. Everything runs **in the browser**: photos are never uploaded, and there is no server to attack.

- Input: JPEG (including **Ultra HDR**), PNG, WebP, AVIF, HEIC/HEIF (iPhone), **JPEG XL** (SDR and HDR), GIF (first frame) and BMP. Upload one file, many files, or `.zip` archives.
- Output: a progressive MozJPEG JPEG at the exact Instagram dimensions, with no EXIF/GPS. It is:
  - **sRGB**, or **Display P3** when the photo is wide-gamut
  - **Ultra HDR** (with a gain map) when the photo is HDR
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
npm test           # unit tests (layout, sniffing, names, zip guards, the libvips pipeline incl. HDR/P3/JXL/HEIC)
npm run build      # typecheck + production build → dist/ (+ dist/_headers)
npm run preview    # serve dist/ with the real production security headers
```

Deploy `dist/` to any static host. The build writes the security headers to `dist/_headers` (Netlify / Cloudflare Pages format). On other hosts, copy them from `security-headers.ts`.

**The host must send the COOP/COEP headers.** The image engine (libvips in WebAssembly) uses threads, so it needs `SharedArrayBuffer`, which browsers only enable on cross-origin-isolated pages. Without the headers the app shows an error banner instead of processing.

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

**What about JPEG XL, AVIF, WebP or HEIC as the output?** Meta's publishing API accepts JPEG only. The app may take PNG or HEIC from your camera roll, but it converts them to JPEG and then re-compresses that JPEG on its servers. Nothing official says Instagram accepts JPEG XL. Even if it did, it would be re-encoded the same way, so a newer format can't make what your followers see any better. JPEG XL is therefore accepted as an **input** only.

**Two JPEG features Instagram *does* use:**
- **Ultra HDR**: a normal JPEG plus a gain map. HDR phones use the gain map to brighten highlights; everything else sees the SDR image. Instagram adopted it on Android in 2024 and also shows it on iPhone.
- **Display P3**: wide colour. Instagram has kept the P3 profile since 2017, so saturated reds and greens from a phone camera aren't flattened to sRGB.

### Quality pipeline

Every step aims to avoid losing anything Instagram would otherwise keep (`src/pipeline.ts`):

1. **Identify** the file by content (magic bytes) and read its dimensions from the header. For HEIC/AVIF this also reads the colour info (`colr` ICC or nclx).
2. **Decode** with **libvips** (wasm-vips): libjpeg-turbo, libultrahdr, libpng, libwebp, libheif/aom (AVIF), libjxl and giflib.
   - HEIC/HEVC uses **libheif-js**, because the wasm-vips build has no HEVC decoder. Its pixels are then tagged with the ICC profile from the file.
   - BMP is decoded by the browser.
3. **Orientation**: EXIF rotation is applied. The Ultra HDR gain map is rotated with the image.
4. **Colour management**: the embedded ICC profile is converted with LittleCMS at 16 bits per channel, using relative colorimetric intent with black-point compensation.
   - Wide-gamut photos (Display P3, Adobe RGB, Rec.2020) stay in **Display P3**.
   - Everything else becomes sRGB.
   - "Keep wide colour" can be turned off to force sRGB.
5. **Resample in linear light** (32-bit float scRGB) with **Lanczos3** by default. Magic Kernel Sharp 2021, which is what Meta uses server-side, is offered as a crisper option. Resampling gamma-encoded values darkens fine detail and edges.
   - Crop maths are in integer source pixels (`src/layout.ts`).
   - Padding (solid colour or blurred photo) is composited in linear light too.
   - Transparency is flattened onto the background colour.
6. **HDR**:
   - **Ultra HDR in**: the gain map is cropped, resized (Lanczos3) and padded alongside the image. Padding uses the *neutral* gain value computed from the map's own min/max boost, gamma and offsets, so padded areas don't glow.
   - **HDR JPEG XL in**: libultrahdr computes a fresh gain map and SDR base from the linear float image.
   - With "Keep HDR" off, HDR sources are tone-mapped by libultrahdr and saved as plain SDR JPEGs.
   - The Ultra HDR v1.0 XMP (`hdrgm` + GContainer) is added next to libultrahdr's ISO 21496-1 metadata, as Android 15+ cameras write it. Decoders that predate ISO 21496-1 still see the HDR (`src/uhdrxmp.ts`).
7. **Encode** with **MozJPEG** (libvips `jpegsave`):
   - **Quality 95** by default
   - **4:4:4 chroma**, so colour edges survive Instagram's own 4:2:0 re-encode better
   - Progressive, with optimised scans and Huffman tables
   - Trellis quantisation, overshoot deringing, and the ImageMagick quant table
   - If a file would exceed 8 MB, quality drops in steps of 3 until it fits, and the card says so.
8. **Metadata**: only the ICC profile (when P3) and the gain map are written. No EXIF, GPS, XMP, camera serials or maker notes; the image is re-encoded from pixels.

Each card shows its badges (**Ultra HDR**, **Display P3**) and any warnings: upscaling, quality lowered, HDR dropped, animation reduced to the first frame.

### Libraries chosen (all self-hosted, pinned to exact versions)

| Need | Library | Why |
|---|---|---|
| Decode, colour, resize, encode, Ultra HDR, JPEG XL | [`wasm-vips`](https://github.com/kleisauke/wasm-vips) 0.0.20 (MIT; libvips 8.19, libultrahdr 2.0, libjxl 0.13, lcms2, MozJPEG) | The same engine as sharp, and the only browser option that does ICC management, linear-light resampling, Ultra HDR gain maps and JPEG XL in one pipeline. Runs in our own worker; the wasm files are served from our origin (`vite.config.ts` → `wasmVipsAssets`). |
| HEIC (HEVC) | [`libheif-js`](https://github.com/catdad-experiments/libheif-js) 1.23.7 (LGPL-3.0) | Includes the libde265 HEVC decoder and needs no `eval`. Lazy-loaded only when a HEIC needs it. |
| Zip in/out | [`fflate`](https://github.com/101arrowz/fflate) (MIT) | Small, fast, and streams, so we can count inflated bytes ourselves. |

Rejected alternatives:
- **jSquash (Squoosh codecs)**: used by the first version. It has good resizers and MozJPEG, but no colour management, no gain maps and no 16-bit/float path. Wide-gamut and HDR photos lost quality.
- **Canvas / `createImageBitmap`**: 8-bit, gamma-space scaling; colour handling varies by browser; drops gain maps.
- **pica**: good, but it builds its workers from `blob:` URLs, which weakens the CSP.
- **Server-side sharp/libvips**: the same quality, but it means uploading private photos and running a server that parses hostile files.
- **ImageMagick-WASM**: large, with a big attack surface.

Similar open-source projects reviewed: [d4mr/bother](https://github.com/d4mr/bother) (browser batch padding), [patrickxchong/InstaSquare](https://www.github.com/patrickxchong/InstaSquare), [artifactdev/InstaCrop](https://github.com/artifactdev/InstaCrop). None of them combines correct Instagram ratios, 1440 output, colour-managed linear-light resampling, MozJPEG, Ultra HDR, HEIC/JXL and safe zip handling.

---

## Security model

**Architecture is the main control.** Files are processed on the user's own device, inside the browser sandbox. There is no upload endpoint, no server-side parsing, no database and no third-party scripts, analytics or CDNs.

| Threat | Mitigation |
|---|---|
| Files disguised as images (SVG with script, HTML, PDF…) | Types are identified by **magic bytes**, never by extension or MIME type. An allow-list of raster formats is enforced, so SVG is never accepted. Results are shown only as `blob:` JPEGs we produced ourselves. |
| Decompression bombs (tiny file, huge pixel count) | Width and height are read from the **file header before decoding** (JPEG SOF, PNG IHDR, GIF, WebP VP8/VP8L/VP8X, BMP, HEIF/AVIF `ispe`, JPEG XL SizeHeader). Anything over **100 MP** or wider/taller than 30,000 px is rejected. The check runs again after decoding. |
| Zip bombs | Inflated bytes are **counted while inflating**; declared sizes are never trusted. Caps: 150 MiB per entry, 1.5 GiB per batch (shared across all zips), 100:1 compression ratio and 2000 entries. Input is fed in 16 KiB slices, so one callback can allocate at most ~16 MiB before a guard fires. Tests cover zips that lie about their sizes. |
| Zip slip / path traversal | Nothing is written to a file system. Entry names are only displayed (via `textContent`) and turned into output names by an allow-list sanitiser (`src/names.ts`), with deduplication. |
| Nested zips, encrypted or exotic entries | Zips inside zips are not opened. Only STORE and DEFLATE entries are accepted. Junk such as `__MACOSX`, AppleDouble files, `.DS_Store` and `Thumbs.db` is skipped. |
| XSS via file names or metadata | No `innerHTML` anywhere: all DOM is built with `textContent` and attributes. The CSP has **Trusted Types** turned on (`require-trusted-types-for 'script'`). The only policies (`insta-prep-worker`, and a `default` policy inside the engine worker for wasm-vips' thread workers) allow same-origin script URLs only. |
| Codec exploits (memory bugs in decoders) | Decoders run in **WebAssembly inside a dedicated Web Worker**. Bugs stay in the WASM sandbox, with no file system and no network beyond the CSP. A crashed or hung worker is terminated and replaced, with a 120 s watchdog. |
| Decoder confusion (a file reaching a parser it wasn't meant for) | libvips normally picks a loader by content, which would expose TIFF, SVG, PDF, FITS, Matlab and others. Here **every loader is blocked** (`operationBlock`) except the single loader for the sniffed type, for the duration of that job. libjxl, which libvips flags as untrusted, only runs for files that really are JPEG XL. HEIC never reaches libvips. Tests cover SVG, TIFF and JXL files claiming to be JPEG. libvips' operation cache is disabled. |
| Privacy leaks in output | All EXIF, GPS, XMP and maker notes are dropped because the image is re-encoded from pixels. |
| Supply chain | 3 runtime dependencies (wasm-vips, libheif-js, fflate), pinned to exact versions with a lockfile, all bundled and self-hosted. `npm audit` was clean at build time. |
| Clickjacking, framing, cross-origin leaks | `frame-ancestors 'none'`, `X-Frame-Options: DENY`, COOP `same-origin` + COEP `require-corp` (cross-origin isolation, also needed for the engine's threads), CORP same-origin, `Referrer-Policy: no-referrer`, and a restrictive `Permissions-Policy`. |

Content-Security-Policy (production):

```
default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self';
img-src 'self' blob:; style-src 'self'; font-src 'none'; manifest-src 'self'; base-uri 'none';
form-action 'none'; frame-ancestors 'none'; object-src 'none';
require-trusted-types-for 'script'; trusted-types insta-prep-worker default; upgrade-insecure-requests
```

`'wasm-unsafe-eval'` is the narrowest permission that lets WebAssembly codecs compile. It does not allow JavaScript `eval`.

## Testing

- `npm test`: unit tests for layout, header sniffing (including JPEG XL codestream/container and HEIF colour boxes), name sanitisation, the zip guards (including a zip bomb that lies about its size) and the libvips pipeline. The pipeline tests cover:
  - linear-light resampling (a checkerboard must average ~188, not 128)
  - P3 kept or converted
  - Ultra HDR crop, with the gain map scaled and padded neutrally
  - the v1.0 XMP + MPF and ISO 21496-1 metadata staying consistent
  - P3 + HDR together
  - HDR JPEG XL → Ultra HDR
  - HEIC with its P3 profile
  - the loader allow-list and pixel bombs
- `e2e/`:
  - `make-fixtures.py` generates real and hostile fixtures:
    - an EXIF-rotated JPEG with GPS data
    - HEIC, AVIF, WebP and transparent PNG files
    - an SVG renamed to `.jpg`
    - a 400 MP header-only PNG
    - a 300 MB zip bomb
    - a zip with traversal names, HTML in a file name and a nested zip
  - `make-hdr-fixtures.mjs` adds Ultra HDR, SDR/HDR JPEG XL and Display P3 fixtures.
  - `smoke.cjs` and `modes.cjs` drive the production build in Chromium under the real CSP. They check:
    - output dimensions, progressive encoding and 4:4:4 sampling
    - no EXIF, and an ICC profile only where expected
    - Ultra HDR structure (MPF + `hdrgm`)
    - that nothing logs a CSP violation or console error

## Known limitations / ideas

- **Video** (Reels) isn't converted. A future version could use WebCodecs for H.264 1080×1920 at 30 fps.
- **Where Instagram shows HDR**: single feed posts and Reels on HDR-capable phones. Stories, carousels, the website and third-party schedulers may show only the SDR base. That base is still full quality.
- **iPhone HDR HEIC** (Apple gain maps) and **PQ/HLG AVIF/HEIC** come out as SDR, with a warning. libheif-js doesn't expose auxiliary gain-map images, and the PQ/HLG → gain-map conversion isn't implemented yet.
- HDR JPEGs written by libultrahdr's own encoder (from HDR JPEG XL) are baseline rather than progressive, at the same quality setting.
- Animated GIF/WebP: only the first frame is used.
- TIFF and camera RAW aren't accepted, to keep the attack surface small. Export to JPEG/JXL first.
- First use downloads the engine (~4 MB gzipped, plus 2 MB for HEIC). After that it's cached.
- Possible additions:
  - "Split panorama into carousel" (seamless swipe)
  - A per-photo manual crop/focal point
  - A PWA/offline install

## Sources

- Meta: [IG User Media reference](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media), [Content Publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing/)
- [Instagram's early adoption of Ultra HDR](https://android-developers.googleblog.com/2024/08/instagrams-early-adoption-of-ultra-hdr-transforms-user-experience.html) (Android Developers blog, 2024)
- [Bringing wide color to Instagram](https://instagram-engineering.com/bringing-wide-color-to-instagram-5a5481802d7d) (Instagram Engineering, 2017)
- [Ultra HDR Image Format v1.1](https://developer.android.com/media/platform/hdr-image-format)
- libvips [Ultra HDR](https://www.libvips.org/API/current/uhdr.html) and [`uhdrsave`](https://www.libvips.org/API/current/method.Image.uhdrsave.html)
- [How to share HDR photos on Instagram or Threads](https://gregbenzphotography.com/hdr-photos/how-to-share-hdr-photos-on-instagram-or-threads/) (Greg Benz)

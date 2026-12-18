<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg" />
    <img src="docs/logo-light.svg" width="112" height="112" alt="Crispost logo: a mountain peak breaking out of the top of a tall photo frame" />
  </picture>
</p>

<h1 align="center">Crispost</h1>

<p align="center"><b>Instagram-ready photos, without the blur.</b><br /><a href="https://crispost.rtfpessoa.xyz/">crispost.rtfpessoa.xyz</a></p>

Get photos ready for Instagram at the highest quality it accepts. Everything runs **in the browser**: photos are never uploaded, and there is no server to attack.

- Input: JPEG (including **Ultra HDR**), PNG, WebP, AVIF, HEIC/HEIF (iPhone), **JPEG XL** (SDR and HDR), GIF (first frame) and BMP. Upload one file, many files, or `.zip` archives.
- Output: a progressive MozJPEG JPEG at the exact Instagram dimensions, with no EXIF/GPS. It is:
  - **sRGB**, or **Display P3** when the photo is wide-gamut
  - **Ultra HDR** (with a gain map) when the photo is HDR
- Choose by **what you're posting**, not by measurements:
  - **Story** (the default) and **Reel cover**: full screen 9:16
  - **Post** and **Carousel**, with a shape picker: Original (the photo's own ratio, kept within what Instagram accepts), Tall 3:4, Portrait 4:5, Square, Wide 1.91:1
- Built for phones: a sticky action button, big touch targets, and **Share all** / **Share**, which open the share sheet: pick Instagram, or *Save Image* to put the untouched JPEG in your camera roll. On computers they download instead.
- Fit modes:
  - **Pad**: no cropping. The padding is a blurred copy of the photo by default, or white, black or a custom colour.
  - **Crop**: you choose the anchor (top/left, centre, bottom/right).
  - Either mode can add an optional uniform border.
- **Adjust per photo**: the ⚙ / *Adjust* button changes one photo's framing, background, border, HDR and wide colour, and re-converts only that photo.
  - **Framing editor**: the photo inside the final shape, exactly as it will be converted. Drag it into place, and zoom anywhere from **Fit** (whole photo) through **Fill** (no bands) to 4× past fill. In between, one side is cropped and the other padded, and both can be moved. Pinch, Ctrl/⌘ + scroll, or the keyboard (arrows move, + and − zoom) work too.
  - It works for every input format (the preview comes from the same engine, upright), and shows how much of the photo is kept and when zooming in would enlarge it.
  - The photo keeps only what you changed. Later changes to the global settings still reach everything else.
  - Adjusted photos get a *Custom* badge, and drafts keep their settings.
  - Post type, shape and resolution stay global, so a carousel or Story set still matches.
- Carousel gives every slide the first slide's shape and size. Instagram crops to the first slide anyway, so you choose the shape instead of Instagram.
- Previews show overlays for the 3:4 profile-grid crop and the Story/Reel UI safe zones.
- **Stories in sequence**:
  - Put photos in order with ↑ ↓. File names (`01_…`, `02_…`) follow the order, and reordering doesn't re-convert.
  - **Preview** plays them full screen the way Instagram does: progress bars, 5 s each, tap to skip, hold to pause, with Instagram's top and bottom bars drawn in.
  - **Post your Stories** gives the exact taps for your phone. On iPhone: **Share all** → *Save Images*, then multi-select them in order in Instagram's Story picker, 10 at a time, and choose *Separate*. On Android: **Share story 1 of N** sends them one by one to Instagram → Stories.
- **Drafts**: *Save draft* keeps the originals, the finished photos, their order and your settings in this browser (IndexedDB) to post later. Nothing is uploaded; drafts stay until you delete them, or until the browser clears unused site data (Safari: after about 7 days).

Requires **Node.js 20.19+ or 22.12+**.

```bash
npm ci
npm start          # build, then serve the production build at http://localhost:4173 (opens the browser)
npm run dev        # development (relaxed CSP so hot reload works)
npm test           # unit tests (layout, sniffing, names, zip guards, the libvips pipeline incl. HDR/P3/JXL/HEIC)
npm run build      # typecheck + production build → dist/ (+ dist/_headers)
npm run preview    # serve dist/ with the real production security headers
```

### Deploy

The image engine (libvips in WebAssembly) uses threads, so it needs `SharedArrayBuffer`, which browsers only enable on **cross-origin-isolated** pages (COOP + COEP headers), served over HTTPS or from `localhost`.

- **GitHub Pages** (this repo): `.github/workflows/pages.yml` tests, builds and deploys on every push to `main`. One-time setup: *Settings → Pages → Source: GitHub Actions*. The base path comes from the Pages configuration: `/` with a custom domain, `/<repo>/` on `<owner>.github.io`.
  - Own subdomain (recommended, and required when your user site has a custom domain that isn't served by GitHub): add a DNS `CNAME` record `crispost` → `<owner>.github.io` (on Cloudflare: *DNS only*, grey cloud), enter `crispost.<your-domain>` under *Settings → Pages → Custom domain*, then tick *Enforce HTTPS* once the certificate is issued. The app then gets its own origin, separate from your other pages.
  GitHub Pages can't send custom headers, so the build also ships `sw.js`, a small service worker that adds **all** the security headers (COOP/COEP, CSP, frame and referrer policies) to every same-origin response. On a first visit the page registers it and reloads once; after that it is isolated straight away. The CSP is also in a `<meta>` tag, so even that first load is locked down. The worker never sees your photos: they're read from disk by the page, never fetched.
- **Netlify / Cloudflare Pages**: deploy `dist/`. The build writes the headers to `dist/_headers`, so the service worker is never needed.
- **Anything else**: send the headers from `security-headers.ts`, or rely on `sw.js` as on GitHub Pages.

Without isolation the app shows an error banner instead of processing.

---

## Research summary: what Instagram accepts (Dec 2026)

| Use | Ratio | Output size | Source / notes |
|---|---|---|---|
| Feed, tall portrait | 3:4 | 1080×1440 / **1440×1920** | Profile grid tiles are 3:4 since Jan 2025, and the app accepts 3:4 since 2025. The Meta API and ads still stop at 4:5. |
| Feed, portrait | 4:5 | 1080×1350 / 1440×1800 | The classic tallest ratio. Use it for ads, boosted posts and scheduling tools. |
| Feed, square | 1:1 | 1080×1080 / 1440×1440 | |
| Feed, landscape | 1.91:1 | 1080×566 / 1440×754 | The widest ratio allowed. 566, not 565: 1080/565 = 1.9115, just over the limit. It shows small in the feed and is heavily cropped on the grid. |
| Story / Reel / Reel cover | 9:16 | **1440×2560** / 1080×1920 | Keep text clear of the top ~14% and bottom ~35% (UI overlays) and ~6% at the sides. A Reel cover also shows as a centred 3:4 tile on the grid. |

From Meta's official [IG User Media reference](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media) and the [Content Publishing guide](https://developers.facebook.com/docs/instagram-platform/content-publishing/):

- Format: **JPEG** is the only image format supported ("extended JPEG formats such as MPO and JPS are not supported").
- File size: **8 MB maximum**.
- Width: **320 px minimum** (smaller images are scaled up) and **1440 px maximum** (larger images are scaled down).
- Aspect ratio: within 4:5 … 1.91:1 for the API. The app also takes 3:4.
- Colour: **sRGB**. Other colour spaces get converted.
- Carousels: up to **20** items, all cropped to the first item's ratio.

The older Help Centre text still says photos are "reduced to 1080 px wide". So 1440 is the documented maximum, but the app may still display 1080. For feed posts the UI offers both and defaults to 1440; a 1080-wide viewer then gets Instagram's own downscale of a sharper source.

For Stories and Reels, Meta documents 1080×1920 for organic posts and recommends 1440×2560 for Story ads. Some creators report sharper Stories from 1440×2560 uploads, so Crispost **defaults to 1440×2560** (the most detail Instagram is given), with 1080×1920 as the *Standard* option. Whether Instagram keeps the extra pixels for regular Stories isn't documented: if it scales them to 1080×1920, the result is still a high-quality downscale. Photos smaller than the target are enlarged, and the card says so.

**Why JPEG?** Instagram re-encodes every upload. A high-quality JPEG at the exact final size gives its encoder the cleanest input. PNG, HEIC and WebP gain nothing, and some are rejected outright.

**What about JPEG XL, AVIF, WebP or HEIC as the output?** Meta's publishing API accepts JPEG only. The app may take PNG or HEIC from your camera roll, but it converts them to JPEG and then re-compresses that JPEG on its servers. Nothing official says Instagram accepts JPEG XL. Even if it did, it would be re-encoded the same way, so a newer format can't make what your followers see any better. JPEG XL is therefore accepted as an **input** only.

**Two JPEG features Instagram *does* use:**
- **Ultra HDR**: a normal JPEG plus a gain map. HDR phones use the gain map to brighten highlights; everything else sees the SDR image. Instagram adopted it on Android in 2024 and also shows it on iPhone.
- **Display P3**: wide colour. Instagram's engineering team described keeping Display P3 end to end in 2017 (iOS upload and display), so saturated reds and greens from a phone camera aren't flattened to sRGB. The publishing API says it converts to sRGB, and Instagram doesn't document what other upload paths do. A P3 file still looks correct in sRGB after a proper conversion, so keeping P3 costs nothing.

### Quality pipeline

Every step aims to avoid losing anything Instagram would otherwise keep (`src/pipeline.ts`):

1. **Identify** the file by content (magic bytes) and read its dimensions from the header, so oversized images are rejected before decoding.
2. **Decode** with **libvips** (wasm-vips): libjpeg-turbo, libultrahdr, libpng, libwebp, libheif/aom (AVIF), libjxl and giflib.
   - Colour info comes from the decoder, per image: the ICC profile, or the CICP code points (`nclx` in AVIF/HEIF, the colour encoding in JPEG XL, `cICP` in PNG). This covers integer PQ/HLG JPEG XL and PNG as well as AVIF. The CICP fields are cleared after reading, so the saver doesn't re-apply them.
   - HEIC/HEVC uses **libheif-js** (through libheif's C API), because the wasm-vips build has no HEVC decoder. It decodes the *primary* image at full precision (16-bit for 10-bit camera HEIF, up to 50 MP), and reads that image's own ICC/nclx rather than the first `colr` box in the file. Chroma is upsampled bilinearly (libheif's default, nearest neighbour, leaves 2×2 colour blocks).
   - 10/12-bit AVIF comes back from libheif MSB-aligned (10-bit white = 65472); it is rescaled to the full 16-bit range so white is white and PQ/HLG code values are exact.
   - BMP is decoded by the browser.
3. **Orientation**: EXIF rotation is applied. The Ultra HDR gain map is rotated with the image.
4. **Colour management**: the embedded ICC profile is converted with LittleCMS at 16 bits per channel, using relative colorimetric intent with black-point compensation.
   - "Wide" is decided from the profile's actual primaries (the area of its rXYZ/gXYZ/bXYZ triangle), not its name. CICP primaries decide for files without ICC.
   - Camera JPEGs that only say "Adobe RGB" in EXIF (InteroperabilityIndex `R03`, no ICC) are treated as Adobe RGB instead of being misread as sRGB.
   - Wide-gamut photos (Display P3, Adobe RGB, ProPhoto, Rec.2020) become **Display P3**; everything else becomes sRGB.
   - "Keep wide colour" can be turned off to force sRGB.
5. **Resample in linear light** (32-bit float scRGB) with **Lanczos3** by default. Resampling gamma-encoded values darkens fine detail and edges.
   - The kernel sees every source pixel, even for big reductions (48 MP → 1440): libvips' default box pre-shrink above 4× is switched off (`gap: 0`); it cost ~2.5 % of fine detail.
   - Enlarging (only for photos smaller than the target) uses libvips' bicubic interpolator whichever resampler is selected.
   - **Anti-ringing**: linear-light Lanczos rings visibly around high-contrast edges (dark halos next to bright skies). The result is clamped to the min/max of the source pixels under each output pixel, which removes the halos and keeps the sharpness.
   - **Sharpen for screen** (optional, off by default, under Advanced): a light unsharp mask on luminance only, after resizing, like Lightroom's output sharpening for screen. It runs in gamma-encoded space so dark and bright sides get the same halo, and the boost is capped at ~6 % of full scale, so hard edges get a thin halo while fine texture gets the full lift. Padding and the gain map are not sharpened.
   - Magic Kernel Sharp 2021 is offered as an option. (Meta's published resizer is the 2013 Magic Kernel Sharp; the 2021 version is just a slightly crisper choice here.)
   - Crop maths are in integer source pixels (`src/layout.ts`).
   - Padding (solid colour or blurred photo) is composited in linear light too.
   - Transparency is flattened onto the background colour.
6. **HDR**:
   - **Ultra HDR in**: the gain map is cropped, resized and padded alongside the image. It keeps up to half the output resolution (more than the source's own map, when the source map was larger relative to the photo). Padding uses the gain value that makes the pad colour look the same in SDR and HDR, computed from the map's own min/max boost, gamma and offsets, so padded areas don't glow.
   - **iPhone HDR HEIC in** (iPhone 12+): Apple's gain map is an auxiliary image (`urn:com:apple:photo:2020:aux:hdrgainmap`). Its headroom comes from the Apple MakerNote (tags 0x21/0x30, using Apple's published formula) or from the gain map's `HDRGainMap:HDRGainMapHeadroom` XMP.
     - Apple's curve (`hdr = sdr · (1 + (H−1) · rec709⁻¹(g))`) is re-expressed *exactly* as an Ultra HDR recovery map (`H^r`, min boost 1, offsets 0). The iPhone's own SDR rendering stays the base image.
     - If libheif returns the gain map turned relative to the photo, the rotation that correlates with the photo's highlights is used.
   - **PQ / HLG / linear HDR in** (HDR AVIF from Lightroom, HDR JPEG XL, 10-bit HLG HEIF from cameras, PQ PNG): the transfer function is decoded to linear light (`src/hdr-transfer.ts`).
     - PQ uses the ST 2084 EOTF. HLG uses the BT.2100 inverse OETF plus OOTF for a 1000-nit display. Both use 203 cd/m² as SDR white (BT.2408).
     - Primaries are converted with exact matrices into the output space, so a BT.2020/P3 HDR photo keeps **Display P3**.
     - The app then builds its **own SDR base and gain map**, instead of libultrahdr's one-pass tone mapper (which assumes 10,000-nit content and gives a dark base with a weak boost):
       - Peak = the 99.9th percentile of max(R,G,B), capped at 16× SDR white.
       - Everything below 80% of SDR white is left untouched. Above that, a smooth, hue-preserving roll-off brings the peak down to SDR white.
       - The gain map is the exact ratio HDR/SDR, stored at half resolution, with `max boost` = peak.
     - The base is encoded with the same progressive MozJPEG settings as every other output.
   - With "Keep HDR" off, HDR sources get the same roll-off and are saved as plain SDR JPEGs.
   - The Ultra HDR v1.0 XMP (`hdrgm` + GContainer) is added next to libultrahdr's ISO 21496-1 metadata, as Android 15+ cameras write it. Decoders that predate ISO 21496-1 still see the HDR (`src/uhdrxmp.ts`).
7. **Encode** with **MozJPEG** (libvips `jpegsave`/`uhdrsave`):
   - **Quality 100** by default. Instagram re-encodes everything, so the file you upload should be as close to lossless as JPEG gets. A 1440×1920 Q100 file is ~2–5 MB, well under the limit. In a simulated Instagram re-encode (Q80 4:2:0) a Q100 upload kept 41.7 dB against 33.9 dB for Q97, so every step down shows.
   - **4:4:4 chroma**, so colour edges survive Instagram's own 4:2:0 re-encode better
   - Progressive, with optimised scans and Huffman tables
   - Trellis quantisation, overshoot deringing, and the ImageMagick quant table
   - If a file would exceed 8 MB (very noisy 1440×2560 photos can), a binary search finds the highest quality that fits, and the card says so.
   - The float image is rounded to the *nearest* 8-bit value (via 16 bit); libvips' direct float → 8-bit path truncates and left ~16 % of pixels one level off.
8. **Metadata**: only the ICC profile (when P3) and the gain map are written. No EXIF, GPS, XMP, camera serials or maker notes; the image is re-encoded from pixels. (libultrahdr also writes a small sRGB ICC profile into the gain-map image itself; it describes the map and doesn't affect the photo.)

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
| Nested zips, encrypted or exotic entries | Zips inside zips are not opened. Only STORE and DEFLATE entries are accepted. Password-protected (ZipCrypto/AES) entries are found from the central directory and skipped with a message, instead of being inflated as garbage. Junk such as `__MACOSX`, AppleDouble files, `.DS_Store` and `Thumbs.db` is skipped. |
| XSS via file names or metadata | No `innerHTML` anywhere: all DOM is built with `textContent` and attributes. The CSP has **Trusted Types** turned on (`require-trusted-types-for 'script'`). The only policies (`crispost-worker`, and a `default` policy inside the engine worker for wasm-vips' thread workers) allow same-origin script URLs only. |
| Codec exploits (memory bugs in decoders) | Decoders run in **WebAssembly inside a dedicated Web Worker**. Bugs stay in the WASM sandbox, with no file system and no network beyond the CSP. A crashed or hung worker is terminated and replaced, with a 120 s watchdog. |
| Decoder confusion (a file reaching a parser it wasn't meant for) | libvips normally picks a loader by content, which would expose TIFF, SVG, PDF, FITS, Matlab and others. Here **every loader is blocked** (`operationBlock`) except the single loader for the sniffed type, for the duration of that job. libjxl, which libvips flags as untrusted, only runs for files that really are JPEG XL. HEIC never reaches libvips. Tests cover SVG, TIFF and JXL files claiming to be JPEG. libvips' operation cache is disabled. |
| Privacy leaks in output | All EXIF, GPS, XMP and maker notes are dropped because the image is re-encoded from pixels. |
| Supply chain | 3 runtime dependencies (wasm-vips, libheif-js, fflate), pinned to exact versions with a lockfile, all bundled and self-hosted. `npm audit` was clean at build time. |
| Clickjacking, framing, cross-origin leaks | `frame-ancestors 'none'`, `X-Frame-Options: DENY`, COOP `same-origin` + COEP `require-corp` (cross-origin isolation, also needed for the engine's threads), CORP same-origin, `Referrer-Policy: no-referrer`, and a restrictive `Permissions-Policy`. HSTS is sent for two years, without `includeSubDomains`, so deploying the app can't affect other subdomains of your domain. |

Content-Security-Policy (production):

```
default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self';
img-src 'self' blob:; style-src 'self'; font-src 'none'; manifest-src 'self'; base-uri 'none';
form-action 'none'; frame-ancestors 'none'; object-src 'none';
require-trusted-types-for 'script'; trusted-types crispost-worker default; upgrade-insecure-requests
```

`'wasm-unsafe-eval'` is the narrowest permission that lets WebAssembly codecs compile. It does not allow JavaScript `eval`.

## Testing

- `npm test`: unit tests for layout, header sniffing (including JPEG XL codestream/container and HEIF colour boxes), name sanitisation, the zip guards (including a zip bomb that lies about its size) and the libvips pipeline. The pipeline tests cover:
  - linear-light resampling (a checkerboard must average ~188, not 128), and no ringing halos at hard edges
  - P3 kept or converted; Adobe RGB detected from EXIF `R03`; gamut decided by primaries
  - Ultra HDR crop, with the gain map scaled and padded neutrally
  - the v1.0 XMP + MPF and ISO 21496-1 metadata staying consistent
  - P3 + HDR together
  - iPhone gain maps → Ultra HDR, including the rotated case
  - PQ and HLG AVIF, 10-bit PQ HEIC, integer PQ JPEG XL and PQ PNG (`cICP`)
  - HDR JPEG XL → Ultra HDR, with a bright, progressive SDR base in P3 and the expected boost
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
  - `make-apple-hdr-heic.py` builds iPhone-style HDR HEICs (aux gain map, MakerNote or XMP headroom, rotated primary) and a 10-bit PQ BT.2020 HEIC, using libheif through ctypes.
  - `overrides.cjs` checks per-photo *Adjust*:
    - only that photo is re-converted
    - its setting survives a global re-convert
    - Reset works, and drafts keep the setting
  - `framing.cjs` checks the framing editor in the app:
    - drag and zoom between fit and fill, and the converted photo matches the editor (mean difference under 4/255)
    - re-open, global shape change, drafts and Reset keep or drop the frame as they should
    - EXIF-rotated and HEIC previews, the carousel's shared shape, and the sheet on a phone
  - `framer.cjs` drives the editor on its own (`e2e/framer/`, no app): mouse, Ctrl + wheel, keyboard and touch pinch. `tests/framer-compare.test.ts` then converts the same frames with the real pipeline and compares them with its screenshots (opt-in: `FRAMER_CASES=<out-dir> FX=<fixtures>`).
  - `stories.cjs` checks the Stories flow:
    - order and renumbering
    - the preview player
    - posting steps on iPhone, and step-by-step sharing on Android
    - drafts: save, reload, open, delete
  - `smoke.cjs` and `modes.cjs` drive the production build in Chromium under the real CSP (`APP_URL` picks the server, e.g. a GitHub-Pages-style headerless server, where `sw.js` supplies the headers). They check:
    - output dimensions, progressive encoding and 4:4:4 sampling
    - no EXIF, and an ICC profile only where expected
    - Ultra HDR structure (MPF + `hdrgm`)
    - that nothing logs a CSP violation or console error

## Posting to Instagram

Crispost prepares the photos and hands them to the phone's share sheet. It doesn't publish to Instagram itself, because a web page can't do that without giving up what the app is for:

- **Meta's Content Publishing API** can publish feed posts, carousels and Stories, but:
  - It only works for Business and Creator accounts, through a Meta app that has passed App Review.
  - It needs a server, because logging in uses a secret that can't live in a web page.
  - It only accepts photos at a public URL ("we will cURL the image… so the image must be on a public server"), so every photo would have to be uploaded.
  - It accepts plain JPEG only ("extended JPEG formats such as MPO… are not supported", which rules out Ultra HDR) and converts to sRGB, so HDR and Display P3 are lost.
- **Instagram's "share to Stories" intents** (`ADD_TO_STORY`, `instagram-stories://`) are for installed phone apps, not web pages. They also take one image at a time.
- **Unofficial APIs** need your password and break Instagram's terms.

So the reliable route is the one Instagram's own app offers: save the photos, then multi-select them in the Story picker (or share them one by one on Android). An optional "publish via API" mode for professional accounts could be added later as an opt-in. It would need a small server (for example a Cloudflare Worker), temporary hosting of each photo, and a Meta app. Stories would lose little, because Stories show the SDR version anyway.

## How it compares (Dec 2026)

We ran the same five photos through two other browser tools: [Insta-fix](https://insta-fix-ashy.vercel.app/) and [InstaCrop](https://instacrop.cliffpanos.com/). The photos were a real photo, a phone photo stored sideways (EXIF orientation 6), a Display P3 photo, an Ultra HDR photo and an iPhone HEIC. Every tool was set to a 4:5 feed post at 1080 × 1350, and we measured the files each one produced.

| | Insta-fix | InstaCrop | Crispost |
|---|---|---|---|
| Sizes | Square, landscape and 4:5, all at 1080 | 4:5 and square, at 1080 | Story, Reel cover, Post and Carousel; 3:4; 1440 wide; 1440 × 2560 Stories |
| JPEG encoding | Browser default: quality ~92, 4:2:0, baseline | Same as Insta-fix | Quality 100, 4:4:4, progressive MozJPEG, kept under 8 MB |
| Resizing | Canvas, gamma space | [pica](https://github.com/nodeca/pica), gamma space | Lanczos3 in linear light with anti-ringing |
| PSNR vs a linear-light Lanczos reference (real photo) | 30.8 dB | 33.1 dB | **48.9 dB** |
| Phone photo stored sideways | ✅ Upright | ❌ Sideways and shrunk inside dark bars | ✅ Upright |
| Average light level on fine detail (stress test) | +22 % | n/a (wrong orientation) | Within 1 % |
| Display P3 | Converted to sRGB | Converted to sRGB | Kept as P3 |
| HDR (Ultra HDR, iPhone HDR) | Dropped | Dropped | Kept (Ultra HDR gain map) |
| HEIC | ✅ | ❌ Fails in Chrome | ✅ |
| JPEG XL, AVIF, .zip input | No | No | Yes |
| Batch | One photo at a time | Yes | Yes |
| Background for padding | Solid colour | Dark fill | Blurred photo (default), or a colour |
| EXIF/GPS removed | Yes | Yes | Yes |
| Security headers (CSP, isolation) | None | None | Full set |

Where the others do better:

- **They load faster.** They are plain canvas apps; Crispost downloads a 4–6 MB processing engine on first visit, which is then cached.
- **Their files are smaller,** ~0.5 MB against ~1.5 MB for the same photo. That is deliberate here: Instagram recompresses every upload, so Crispost gives it the cleanest starting point while staying under the 8 MB limit.
- **InstaCrop looks slightly crisper.** Its edge-sharpness score is ~10 % above an unsharpened reference, which suggests it sharpens. Crispost matches the reference by default; Advanced > Sharpen for screen adds light output sharpening.
- **InstaCrop gives each image a score** for how well it fits Instagram's rules. Crispost always outputs a compliant size, so it doesn't need one.
- **Insta-fix accepts paste from the clipboard and TIFF files.**
- **Both tag their output as sRGB explicitly.** This makes no visible difference, because untagged images are treated as sRGB.

## Known limitations / ideas

- **Video** (Reels) isn't converted. A future version could use WebCodecs for H.264 1080×1920 at 30 fps.
- **Where Instagram shows HDR** depends on the upload path and isn't documented. Reports agree that single feed posts uploaded from the phone app can show HDR on HDR screens. Stories, the website and third-party schedulers show the SDR base. Carousels reportedly keep HDR only when all slides are the same size, which carousel mode guarantees. Either way the SDR base is a complete, full-quality photo.
- **HDR made from PQ/HLG/JPEG XL**: the peak is capped at 16× SDR white (about 3,250 nits), and the brightest 0.1% of pixels above the 99.9th-percentile peak are clipped to it. The gain map is half resolution, like phone cameras write it.
- iPhone HEIC from iOS 18+ also carries an ISO 21496-1 (`tmap`) gain map next to Apple's legacy one. The app reads the legacy one, which current iPhones still write. HEIC gain-map support is tested with synthetic files built to Apple's documented layout (`e2e/make-apple-hdr-heic.py`), not with a real iPhone photo.
- Animated GIF/WebP: only the first frame is used.
- TIFF and camera RAW aren't accepted, to keep the attack surface small. Export to JPEG/JXL first.
- First use downloads the engine (~4 MB gzipped, plus 2 MB for HEIC). After that it's cached.
- No dithering before the 8-bit encode: very smooth gradients (skies, the blurred background) can show faint 8-bit steps when contrast is pushed. Whether dither would survive Instagram's re-encode is untested.
- The Display P3 profile written is libvips' compact ICC v4 profile (accurate to ~0.1 %), not Apple's own `Display P3` profile.
- Gain maps stored inside AVIF or JPEG XL (ISO 21496-1 `tmap`) are not read; those files are treated by their own transfer function.
- Gain maps the app computes (from PQ/HLG/JPEG XL) are single-channel at half resolution. Single-channel is exact here because the roll-off scales R, G and B by the same factor; full resolution would make the file larger for little visible gain.
- The anti-ringing clamp adds ~2 s per 48 MP photo.
- Opening the app from a phone on your LAN (`http://192.168.x.x`) won't work: cross-origin isolation needs `localhost` or HTTPS. Deploy it, or use an HTTPS tunnel.
- Possible additions:
  - Opt-in direct publishing through Meta's API for professional accounts (see *Posting to Instagram*)
  - "Split panorama into carousel" (seamless swipe)
  - A per-photo manual crop/focal point
  - A PWA/offline install

## Sources

- Meta: [Sharing to Stories](https://developers.facebook.com/docs/instagram-platform/sharing-to-stories) (phone-app intents)
- [web.dev: Share files](https://web.dev/articles/files/share-files) (Web Share API with files)
- Meta: [IG User Media reference](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media), [Content Publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing/)
- [Instagram's early adoption of Ultra HDR](https://android-developers.googleblog.com/2024/08/instagrams-early-adoption-of-ultra-hdr-transforms-user-experience.html) (Android Developers blog, 2024)
- [Bringing wide color to Instagram](https://instagram-engineering.com/bringing-wide-color-to-instagram-5a5481802d7d) (Instagram Engineering, 2017)
- [Ultra HDR Image Format v1.1](https://developer.android.com/media/platform/hdr-image-format)
- libvips [Ultra HDR](https://www.libvips.org/API/current/uhdr.html) and [`uhdrsave`](https://www.libvips.org/API/current/method.Image.uhdrsave.html)
- [How to share HDR photos on Instagram or Threads](https://gregbenzphotography.com/hdr-photos/how-to-share-hdr-photos-on-instagram-or-threads/) (Greg Benz)
- Apple: [Applying Apple HDR effect to your photos](https://developer.apple.com/documentation/appkit/applying-apple-hdr-effect-to-your-photos) (gain-map headroom formula)
- [libultrahdr](https://github.com/google/libultrahdr)
- John Costella, [Magic Kernel Sharp](https://johncostella.com/magic/) (used by Facebook/Instagram)
- ITU-R [BT.2100](https://www.itu.int/rec/R-REC-BT.2100) (PQ/HLG) and [BT.2408](https://www.itu.int/pub/R-REP-BT.2408) (203 cd/m² reference white)
- Nicolas Robidoux, [resampling in linear light and halo control](https://legacy.imagemagick.org/Usage/filter/nicolas/) (ImageMagick Usage)

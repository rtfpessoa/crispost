// Generates HDR / wide-gamut / JPEG XL fixtures with libvips itself.
// Usage: node e2e/make-hdr-fixtures.mjs <fixtures-dir>
import Vips from 'wasm-vips';
import fs from 'node:fs';
const out = process.argv[2];
const vips = await Vips({ dynamicLibraries: ['vips-jxl.wasm', 'vips-heif.wasm'] });
const x = vips.Image.xyz(2400, 1800);
const r = x.extractBand(0).linear(255 / 2400, 0);
const g = x.extractBand(1).linear(255 / 1800, 0);
const photo = r.bandjoin([g, r.linear(-1, 255)]).cast('uchar').copy({ interpretation: 'srgb' });
// Ultra HDR JPEG (bright highlights x4), with EXIF orientation 6 to test gain-map rotation
const hdr = photo.colourspace('scrgb').linear([4, 4, 4], [0, 0, 0]);
fs.writeFileSync(`${out}/ultrahdr.jpg`, hdr.uhdrsaveBuffer({ Q: 95 }));
// SDR JPEG XL and HDR JPEG XL
fs.writeFileSync(`${out}/photo.jxl`, photo.jxlsaveBuffer({ Q: 95 }));
fs.writeFileSync(`${out}/hdr.jxl`, hdr.jxlsaveBuffer({ Q: 95 }));
// Display P3 JPEG with embedded profile
fs.writeFileSync(`${out}/p3.jpg`, photo.iccTransform('p3', { input_profile: 'srgb' }).jpegsaveBuffer({ Q: 95, keep: 'icc' }));
console.log('ok');

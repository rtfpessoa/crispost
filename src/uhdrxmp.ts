/**
 * Adds Ultra HDR v1.0 XMP (hdrgm + GContainer) to a JPEG written by libultrahdr 2.x, which only
 * writes ISO 21496-1 metadata. Android 15+ cameras write both; older decoders (Android 14,
 * and apps built on them) only understand the XMP. Without it those decoders show SDR.
 *
 * Layout of the input: [primary JPEG with APP2 "MPF"] [gain-map JPEG]. We insert one APP1 XMP
 * segment into each image and patch the MPF entry sizes. The primary's XMP goes *before* the MPF
 * segment, so the MPF-relative offset of the gain map does not change.
 */

export type GainMapParams = {
  minContentBoost: number[]; // linear, per channel (1 or 3)
  maxContentBoost: number[];
  gamma: number[];
  offsetSdr: number[];
  offsetHdr: number[];
  hdrCapacityMin: number; // linear
  hdrCapacityMax: number;
};

const NS_HDRGM = 'http://ns.adobe.com/hdr-gain-map/1.0/';
const XMP_ID = 'http://ns.adobe.com/xap/1.0/\0';

const fmt = (v: number) => {
  if (!Number.isFinite(v)) throw new Error('Invalid gain-map metadata.');
  return String(Math.round(v * 1e6) / 1e6);
};
const allSame = (a: number[]) => a.every((x) => Math.abs(x - a[0]) < 1e-9);

/** hdrgm attributes for a per-channel value: scalar attribute if identical, else an rdf:Seq element. */
function channelField(name: string, vals: number[], map: (v: number) => number) {
  if (allSame(vals)) return { attr: ` hdrgm:${name}="${fmt(map(vals[0]))}"`, elem: '' };
  const items = vals.map((v) => `<rdf:li>${fmt(map(v))}</rdf:li>`).join('');
  return { attr: '', elem: `<hdrgm:${name}><rdf:Seq>${items}</rdf:Seq></hdrgm:${name}>` };
}

function wrap(description: string) {
  return (
    `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
    description +
    `</rdf:RDF></x:xmpmeta>`
  );
}

export function gainMapXmp(p: GainMapParams): string {
  const f = [
    channelField('GainMapMin', p.minContentBoost, Math.log2),
    channelField('GainMapMax', p.maxContentBoost, Math.log2),
    channelField('Gamma', p.gamma, (v) => v),
    channelField('OffsetSDR', p.offsetSdr, (v) => v),
    channelField('OffsetHDR', p.offsetHdr, (v) => v),
  ];
  const attrs =
    f.map((x) => x.attr).join('') +
    ` hdrgm:HDRCapacityMin="${fmt(Math.log2(p.hdrCapacityMin))}" hdrgm:HDRCapacityMax="${fmt(Math.log2(p.hdrCapacityMax))}" hdrgm:BaseRenditionIsHDR="False"`;
  const elems = f.map((x) => x.elem).join('');
  return wrap(
    `<rdf:Description rdf:about="" xmlns:hdrgm="${NS_HDRGM}" hdrgm:Version="1.0"${attrs}` + (elems ? `>${elems}</rdf:Description>` : '/>'),
  );
}

export function primaryXmp(gainMapLength: number): string {
  return wrap(
    `<rdf:Description rdf:about="" xmlns:Container="http://ns.google.com/photos/1.0/container/" ` +
      `xmlns:Item="http://ns.google.com/photos/1.0/container/item/" xmlns:hdrgm="${NS_HDRGM}" hdrgm:Version="1.0">` +
      `<Container:Directory><rdf:Seq>` +
      `<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="Primary" Item:Mime="image/jpeg"/></rdf:li>` +
      `<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="GainMap" Item:Mime="image/jpeg" Item:Length="${gainMapLength}"/></rdf:li>` +
      `</rdf:Seq></Container:Directory></rdf:Description>`,
  );
}

function app1(xmp: string): Uint8Array {
  const body = new TextEncoder().encode(XMP_ID + xmp);
  const len = body.length + 2;
  if (len > 0xffff) throw new Error('XMP too large');
  const seg = new Uint8Array(len + 2);
  seg.set([0xff, 0xe1, len >> 8, len & 0xff]);
  seg.set(body, 4);
  return seg;
}

type Seg = { marker: number; start: number; end: number };

/** Marker segments of one JPEG up to (not including) SOS. */
function segments(b: Uint8Array, start: number): Seg[] {
  if (b[start] !== 0xff || b[start + 1] !== 0xd8) throw new Error('Not a JPEG');
  const out: Seg[] = [];
  let i = start + 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) throw new Error('Corrupt JPEG marker stream');
    const marker = b[i + 1];
    if (marker === 0xda) break;
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2 || i + 2 + len > b.length) throw new Error('Corrupt JPEG segment');
    out.push({ marker, start: i, end: i + 2 + len });
    i += 2 + len;
  }
  return out;
}

const hasHdrgmXmp = (b: Uint8Array, segs: Seg[]) =>
  segs.some((s) => s.marker === 0xe1 && new TextDecoder('latin1').decode(b.subarray(s.start + 4, s.end)).includes(NS_HDRGM));

/** Insert `seg` into `jpeg` (one image starting at 0) after APP0/leading APP1 segments. */
function insertAfterLeading(jpeg: Uint8Array, seg: Uint8Array): { out: Uint8Array; at: number } {
  const segs = segments(jpeg, 0);
  let at = 2;
  for (const s of segs) {
    if (s.marker === 0xe0 || s.marker === 0xe1) at = s.end;
    else break;
  }
  const out = new Uint8Array(jpeg.length + seg.length);
  out.set(jpeg.subarray(0, at));
  out.set(seg, at);
  out.set(jpeg.subarray(at), at + seg.length);
  return { out, at };
}

export function addUltraHdrXmp(jpeg: Uint8Array, p: GainMapParams): Uint8Array {
  const segs = segments(jpeg, 0);
  if (hasHdrgmXmp(jpeg, segs)) return jpeg;
  const mpf = segs.find((s) => s.marker === 0xe2 && jpeg[s.start + 4] === 0x4d && jpeg[s.start + 5] === 0x50 && jpeg[s.start + 6] === 0x46 && jpeg[s.start + 7] === 0);
  if (!mpf) throw new Error('No MPF segment');
  const tiff = mpf.start + 8;
  const le = jpeg[tiff] === 0x49;
  const dv = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  const u16 = (o: number) => dv.getUint16(o, le);
  const u32 = (o: number) => dv.getUint32(o, le);
  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > mpf.end) throw new Error('Corrupt MPF');
  let entries = -1;
  let count = 0;
  for (let k = 0, n = u16(ifd); k < n; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > mpf.end) throw new Error('Corrupt MPF');
    if (u16(e) === 0xb002) {
      count = u32(e + 4) / 16;
      entries = tiff + u32(e + 8);
    }
  }
  if (count !== 2 || entries < 0 || entries + 32 > mpf.end) throw new Error('Expected a 2-image MPF');
  const primarySize = u32(entries + 4);
  const gainOffset = u32(entries + 16 + 8);
  const gainSize = u32(entries + 16 + 4);
  const gainStart = tiff + gainOffset;
  if (gainStart + gainSize > jpeg.length || primarySize > gainStart) throw new Error('Corrupt MPF offsets');

  const gain = insertAfterLeading(jpeg.slice(gainStart, gainStart + gainSize), app1(gainMapXmp(p))).out;
  const primXmp = app1(primaryXmp(gain.length));
  // Primary: insert XMP before the MPF segment (after APP0/APP1), so the gain-map offset is unchanged.
  const primary = jpeg.slice(0, gainStart);
  const at = Math.min(insertAfterLeading(primary, new Uint8Array(0)).at, mpf.start);
  const out = new Uint8Array(primary.length + primXmp.length + gain.length);
  out.set(primary.subarray(0, at));
  out.set(primXmp, at);
  out.set(primary.subarray(at), at + primXmp.length);
  out.set(gain, primary.length + primXmp.length);

  // Patch MPF sizes (the MPF segment moved by primXmp.length).
  const odv = new DataView(out.buffer);
  const shift = primXmp.length;
  odv.setUint32(entries + shift + 4, primarySize + shift, le);
  odv.setUint32(entries + shift + 16 + 4, gain.length, le);
  return out;
}

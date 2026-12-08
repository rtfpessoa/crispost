"""Build synthetic iPhone-style HDR HEICs (Apple legacy gain map) for tests.

Uses the libheif shipped inside pillow-heif via ctypes:
    python -m venv v && v/bin/pip install pillow-heif numpy
    v/bin/python e2e/make-apple-hdr-heic.py tests/fixtures

Writes:
  apple-hdr.heic      Display P3 primary + 1/4-res aux "urn:com:apple:photo:2020:aux:hdrgainmap";
                      headroom only in the Apple MakerNote (tags 0x21=1.2, 0x30=0.005 → 2^2.65)
  apple-hdr-rot.heic  same, but headroom only in the gain map's XMP (HDRGainMapHeadroom=4), and an
                      'irot' (90°) on the primary *only* — the gain map is stored unrotated.
  pq.heic             10-bit PQ / BT.2020 HEIC (HDR10-style): 203-nit ramp + 1000-nit block.
"""
import ctypes as C
import glob
import os
import struct
import sys

import numpy as np
import pillow_heif

LIB = C.CDLL(glob.glob(os.path.join(os.path.dirname(pillow_heif.__file__), '..', 'pillow_heif.libs', 'libheif-*.so*'))[0])


class Err(C.Structure):
    _fields_ = [('code', C.c_int), ('subcode', C.c_int), ('message', C.c_char_p)]


def ok(e):
    if e.code:
        raise RuntimeError(e.message)


for name, res, args in [
    ('heif_context_alloc', C.c_void_p, []),
    ('heif_context_get_encoder_for_format', Err, [C.c_void_p, C.c_int, C.POINTER(C.c_void_p)]),
    ('heif_encoder_set_lossy_quality', Err, [C.c_void_p, C.c_int]),
    ('heif_image_create', Err, [C.c_int, C.c_int, C.c_int, C.c_int, C.POINTER(C.c_void_p)]),
    ('heif_image_add_plane', Err, [C.c_void_p, C.c_int, C.c_int, C.c_int, C.c_int]),
    ('heif_image_get_plane', C.POINTER(C.c_uint8), [C.c_void_p, C.c_int, C.POINTER(C.c_int)]),
    ('heif_image_set_raw_color_profile', Err, [C.c_void_p, C.c_char_p, C.c_void_p, C.c_size_t]),
    ('heif_context_encode_image', Err, [C.c_void_p, C.c_void_p, C.c_void_p, C.c_void_p, C.POINTER(C.c_void_p)]),
    ('heif_image_handle_get_item_id', C.c_uint32, [C.c_void_p]),
    ('heif_context_add_item_reference', Err, [C.c_void_p, C.c_uint32, C.c_uint32, C.c_uint32]),
    ('heif_item_add_raw_property', Err, [C.c_void_p, C.c_uint32, C.c_uint32, C.c_void_p, C.c_void_p, C.c_size_t, C.c_int, C.POINTER(C.c_uint32)]),
    ('heif_context_set_primary_image', Err, [C.c_void_p, C.c_void_p]),
    ('heif_context_add_exif_metadata', Err, [C.c_void_p, C.c_void_p, C.c_void_p, C.c_int]),
    ('heif_context_add_XMP_metadata', Err, [C.c_void_p, C.c_void_p, C.c_void_p, C.c_int]),
    ('heif_context_write_to_file', Err, [C.c_void_p, C.c_char_p]),
    ('heif_nclx_color_profile_alloc', C.c_void_p, []),
    ('heif_nclx_color_profile_set_color_primaries', Err, [C.c_void_p, C.c_uint16]),
    ('heif_nclx_color_profile_set_transfer_characteristics', Err, [C.c_void_p, C.c_uint16]),
    ('heif_nclx_color_profile_set_matrix_coefficients', Err, [C.c_void_p, C.c_uint16]),
    ('heif_image_set_nclx_color_profile', Err, [C.c_void_p, C.c_void_p]),
    ('heif_encoding_options_alloc', C.c_void_p, []),
]:
    f = getattr(LIB, name)
    f.restype, f.argtypes = res, args

fourcc = lambda s: struct.unpack('>I', s)[0]
W, H = 640, 480


def icc_from_fixture(path):
    b = open(path, 'rb').read()
    i = b.find(b'prof')
    n = struct.unpack('>I', b[i - 4:i])[0]
    return b[i + 4:i - 4 + n]


def plane(img, ch):
    stride = C.c_int()
    return LIB.heif_image_get_plane(img, ch, C.byref(stride)), stride.value


def encode_rgb(ctx, enc, rgb, icc):
    img = C.c_void_p()
    ok(LIB.heif_image_create(W, H, 1, 10, C.byref(img)))  # RGB, interleaved RGB
    ok(LIB.heif_image_add_plane(img, 10, W, H, 8))
    p, stride = plane(img, 10)
    for y in range(H):
        C.memmove(C.addressof(p.contents) + y * stride, rgb[y].tobytes(), W * 3)
    ok(LIB.heif_image_set_raw_color_profile(img, b'prof', icc, len(icc)))
    h = C.c_void_p()
    ok(LIB.heif_context_encode_image(ctx, img, enc, None, C.byref(h)))
    return h


def encode_grey(ctx, enc, g):
    gh, gw = g.shape
    img = C.c_void_p()
    ok(LIB.heif_image_create(gw, gh, 2, 0, C.byref(img)))  # monochrome
    ok(LIB.heif_image_add_plane(img, 0, gw, gh, 8))
    p, stride = plane(img, 0)
    for y in range(gh):
        C.memmove(C.addressof(p.contents) + y * stride, g[y].tobytes(), gw)
    h = C.c_void_p()
    ok(LIB.heif_context_encode_image(ctx, img, enc, None, C.byref(h)))
    return h


def exif_with_apple_makernote(m33, m48):
    # TIFF (MM) → IFD0{ExifIFD} → ExifIFD{MakerNote} → "Apple iOS" makernote with tags 0x21, 0x30 (SRATIONAL)
    def srat(v):
        return struct.pack('>ii', int(round(v * 1000)), 1000)

    mn_ifd_off = 14
    vals_off = mn_ifd_off + 2 + 2 * 12 + 4
    mn = b'Apple iOS\0' + b'\x00\x01' + b'MM'
    mn += struct.pack('>H', 2)
    mn += struct.pack('>HHII', 0x21, 10, 1, vals_off)
    mn += struct.pack('>HHII', 0x30, 10, 1, vals_off + 8)
    mn += struct.pack('>I', 0)
    mn += srat(m33) + srat(m48)
    ifd0 = 8
    exif_ifd = ifd0 + 2 + 12 + 4
    mn_off = exif_ifd + 2 + 12 + 4
    t = b'MM\x00\x2a' + struct.pack('>I', ifd0)
    t += struct.pack('>H', 1) + struct.pack('>HHII', 0x8769, 4, 1, exif_ifd) + struct.pack('>I', 0)
    t += struct.pack('>H', 1) + struct.pack('>HHII', 0x927C, 7, len(mn), mn_off) + struct.pack('>I', 0)
    return t + mn


def build(out, *, makernote=None, xmp_headroom=None, rotate=False):
    ctx = LIB.heif_context_alloc()
    enc = C.c_void_p()
    ok(LIB.heif_context_get_encoder_for_format(ctx, 1, C.byref(enc)))  # HEVC
    ok(LIB.heif_encoder_set_lossy_quality(enc, 92))
    yy, xx = np.mgrid[0:H, 0:W]
    rgb = np.stack([xx * 200 // W, yy * 200 // H, np.full_like(xx, 90)], -1).astype(np.uint8)
    # a bright "sky" block in the top-left quadrant (where the gain map boosts)
    rgb[40:200, 40:300] = (250, 250, 245)
    icc = icc_from_fixture(os.path.join(os.path.dirname(__file__), '..', 'tests', 'fixtures', 'p3.heic'))
    hp = encode_rgb(ctx, enc, rgb, icc)
    g = np.zeros((H // 4, W // 4), np.uint8)
    g[10:50, 10:75] = 255  # full boost on the bright block
    hg = encode_grey(ctx, enc, g)
    pid, gid = LIB.heif_image_handle_get_item_id(hp), LIB.heif_image_handle_get_item_id(hg)
    ok(LIB.heif_context_add_item_reference(ctx, fourcc(b'auxl'), gid, pid))
    urn = b'\0\0\0\0' + b'urn:com:apple:photo:2020:aux:hdrgainmap\0'  # auxC FullBox payload
    prop = C.c_uint32()
    ok(LIB.heif_item_add_raw_property(ctx, gid, fourcc(b'auxC'), None, urn, len(urn), 1, C.byref(prop)))
    if rotate:
        ok(LIB.heif_item_add_raw_property(ctx, pid, fourcc(b'irot'), None, b'\x01', 1, 1, C.byref(prop)))
    ok(LIB.heif_context_set_primary_image(ctx, hp))
    if makernote:
        ex = exif_with_apple_makernote(*makernote)
        ok(LIB.heif_context_add_exif_metadata(ctx, hp, ex, len(ex)))
    if xmp_headroom:
        x = (
            '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
            '<rdf:Description rdf:about="" xmlns:HDRGainMap="http://ns.apple.com/HDRGainMap/1.0/">'
            f'<HDRGainMap:HDRGainMapVersion>131072</HDRGainMap:HDRGainMapVersion>'
            f'<HDRGainMap:HDRGainMapHeadroom>{xmp_headroom}</HDRGainMap:HDRGainMapHeadroom>'
            '</rdf:Description></rdf:RDF></x:xmpmeta>'
        ).encode()
        ok(LIB.heif_context_add_XMP_metadata(ctx, hg, x, len(x)))
    ok(LIB.heif_context_write_to_file(ctx, out.encode()))
    print(out, os.path.getsize(out), 'bytes')


def pq_signal(nits):
    m1, m2 = 2610 / 16384, 2523 / 4096 * 128
    c1, c2, c3 = 3424 / 4096, 2413 / 4096 * 32, 2392 / 4096 * 32
    y = (np.asarray(nits, np.float64) / 10000) ** m1
    return ((c1 + c2 * y) / (1 + c3 * y)) ** m2


def build_pq(out):
    """10-bit PQ / BT.2020 HEIC: a 203-nit (reference white) grey ramp + a 1000-nit highlight block."""
    w, h = 320, 240
    ctx = LIB.heif_context_alloc()
    enc = C.c_void_p()
    ok(LIB.heif_context_get_encoder_for_format(ctx, 1, C.byref(enc)))
    ok(LIB.heif_encoder_set_lossy_quality(enc, 95))
    nits = np.tile(np.linspace(1, 203, w), (h, 1))
    nits[40:120, 40:160] = 1000
    code = np.round(pq_signal(nits) * 1023).astype('<u2')
    rgb = np.repeat(code[:, :, None], 3, axis=2)
    img = C.c_void_p()
    ok(LIB.heif_image_create(w, h, 1, 14, C.byref(img)))  # RGB, interleaved RRGGBB_LE
    ok(LIB.heif_image_add_plane(img, 10, w, h, 10))
    p, stride = plane(img, 10)
    for y in range(h):
        C.memmove(C.addressof(p.contents) + y * stride, rgb[y].tobytes(), w * 6)
    nclx = LIB.heif_nclx_color_profile_alloc()
    ok(LIB.heif_nclx_color_profile_set_color_primaries(nclx, 9))
    ok(LIB.heif_nclx_color_profile_set_transfer_characteristics(nclx, 16))
    ok(LIB.heif_nclx_color_profile_set_matrix_coefficients(nclx, 9))
    ok(LIB.heif_image_set_nclx_color_profile(img, nclx))
    # heif_encoding_options (libheif 1.23, x86-64): output_nclx_profile @8, macOS…no_nclx_profile @16
    opts = LIB.heif_encoding_options_alloc()
    C.c_void_p.from_address(opts + 8).value = nclx
    C.c_uint8.from_address(opts + 16).value = 0
    hh = C.c_void_p()
    ok(LIB.heif_context_encode_image(ctx, img, enc, opts, C.byref(hh)))
    ok(LIB.heif_context_write_to_file(ctx, out.encode()))
    print(out, os.path.getsize(out), 'bytes')


d = sys.argv[1] if len(sys.argv) > 1 else '.'
build(os.path.join(d, 'apple-hdr.heic'), makernote=(1.2, 0.005))
build(os.path.join(d, 'apple-hdr-rot.heic'), xmp_headroom=4.0, rotate=True)
build_pq(os.path.join(d, 'pq.heic'))

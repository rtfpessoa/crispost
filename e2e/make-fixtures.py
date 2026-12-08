# Generates test fixtures (incl. malicious ones). Usage: pip install pillow pillow-heif; python3 e2e/make-fixtures.py <empty-dir>
import sys, os, zipfile, io
from PIL import Image, ImageDraw
import pillow_heif
pillow_heif.register_heif_opener()
out = sys.argv[1]

def scene(w, h, label):
    im = Image.new('RGB', (w, h))
    d = ImageDraw.Draw(im)
    for y in range(0, h, 4):
        d.line([(0, y), (w, y)], fill=(int(255*y/h), 120, int(255*(1-y/h))))
    for x in range(0, w, max(1, w//40)):
        d.line([(x, 0), (x, h)], fill=(255, 255, 255), width=2)
    d.rectangle([w*0.1, h*0.1, w*0.3, h*0.3], fill=(255, 220, 0))  # yellow marker top-left
    d.text((w*0.4, h*0.45), label, fill=(0, 0, 0))
    return im

# landscape 4:3 with EXIF orientation 6 (should display portrait 3024x4032) + GPS
im = scene(4032, 3024, 'rot6')
exif = Image.Exif(); exif[0x0112] = 6; exif[0x8825] = {1: 'N', 2: (38.0, 42.0, 0.0)}
im.save(f'{out}/phone_rotated.jpg', quality=95, exif=exif.tobytes())
# 9:16 tall phone screenshot (PNG)
scene(1170, 2532, 'tall').save(f'{out}/tall_screenshot.png')
# panorama
scene(8000, 2000, 'pano').save(f'{out}/panorama.webp', quality=90)
# transparent PNG
t = Image.new('RGBA', (1500, 1500), (0, 0, 0, 0)); ImageDraw.Draw(t).ellipse([100, 100, 1400, 1400], fill=(200, 30, 90, 255))
t.save(f'{out}/logo_transparent.png')
# small image (no upscale test)
scene(640, 800, 'small').save(f'{out}/small.jpg', quality=92)
# HEIC (iPhone-like)
scene(4032, 3024, 'heic').save(f'{out}/iphone.heic', quality=90)
# AVIF
try:
    scene(2000, 1500, 'avif').save(f'{out}/photo.avif', quality=80)
except Exception as e:
    print('avif skipped', e)
# malicious-ish: svg renamed as jpg, html as png
open(f'{out}/evil.jpg', 'w').write('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')
# decompression bomb PNG: 20000x20000 header (tiny file)
import struct, zlib
buf = io.BytesIO(); Image.new('L', (8, 8)).save(buf, 'PNG'); b = bytearray(buf.getvalue())
b[16:24] = struct.pack('>II', 20000, 20000); b[29:33] = struct.pack('>I', zlib.crc32(bytes(b[12:29])))
open(f'{out}/pixel_bomb.png', 'wb').write(b)
# zip with images, junk, traversal names, nested zip
with zipfile.ZipFile(f'{out}/batch.zip', 'w', zipfile.ZIP_DEFLATED) as z:
    z.write(f'{out}/small.jpg', '../../../etc/small.jpg')
    z.write(f'{out}/tall_screenshot.png', 'Holiday/<img src=x onerror=alert(1)>.png')
    z.writestr('__MACOSX/Holiday/._x.png', b'junk')
    z.writestr('.DS_Store', b'junk')
    z.writestr('Holiday/notes.txt', b'hello')
    inner = io.BytesIO()
    with zipfile.ZipFile(inner, 'w') as iz: iz.writestr('a.jpg', b'x')
    z.writestr('nested.zip', inner.getvalue())
# zip bomb: 300 MB of zeros
with zipfile.ZipFile(f'{out}/bomb.zip', 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    with z.open('huge.jpg', 'w', force_zip64=True) as f:
        chunk = b'\0' * (1 << 20)
        for _ in range(300): f.write(chunk)
for f in sorted(os.listdir(out)): print(f, os.path.getsize(f'{out}/{f}'))

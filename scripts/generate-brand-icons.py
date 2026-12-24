"""Rebuild 3bot Blog icon derivatives without modifying the supplied source.

Optional maintainer-only tool; requires Pillow, not a runtime/build dependency.
"""
from pathlib import Path
from PIL import Image

root = Path(__file__).resolve().parent.parent
source = root / 'assets/brand/3bot-blog.png'
output = root / 'public/icons'
art = Image.open(source).convert('RGB')
assert art.width == art.height, 'Expected a square source icon'
resample = Image.Resampling.LANCZOS

for size in (16, 32, 96, 192, 512):
    art.resize((size, size), resample).save(output / f'icon-{size}.png', optimize=True)
art.resize((180, 180), resample).save(output / 'apple-touch-icon.png', optimize=True)
# The maskable safe circle has an 80%-diameter. A 56%-wide inscribed
# square keeps even the four corners of the original image in that circle.
for size in (192, 512):
    side = int(size * 0.56)
    canvas = Image.new('RGB', (size, size), '#07112E')
    canvas.paste(art.resize((side, side), resample), ((size - side) // 2, (size - side) // 2))
    canvas.save(output / f'icon-maskable-{size}.png', optimize=True)
art.resize((48, 48), resample).save(root / 'public/favicon.ico', sizes=[(16,16), (32,32), (48,48)])

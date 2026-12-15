"""Pixel-hinted favicon bitmaps: the mark snapped to whole pixels at 1×, 2× and 3×."""
import os, sys
sys.path.insert(0, os.path.dirname(__file__))
from build import ROOT
from PIL import Image, ImageDraw
from cells import grid
CARBON, PAPER, MARK = (0x22, 0x22, 0x21, 255), (0xEE, 0xEB, 0xE3, 255), (0xFF, 0xE1, 0x4D, 255)

def tile(size, unit, ox, oy):
    ss = 8
    big = Image.new("RGBA", (size * ss, size * ss), (0, 0, 0, 0))
    ImageDraw.Draw(big).rounded_rectangle((0, 0, size * ss - 1, size * ss - 1), radius=round(size * 0.22 * ss), fill=CARBON)
    im = big.resize((size, size), Image.LANCZOS)
    d = ImageDraw.Draw(im)
    for y, row in enumerate(grid(5)):
        for x, on in enumerate(row):
            if on: d.rectangle((ox + x * unit, oy + y * unit, ox + (x + 1) * unit - 1, oy + (y + 1) * unit - 1), fill=PAPER)
    d.rectangle((ox + 3 * unit, oy + 6 * unit, ox + 4 * unit - 1, oy + 7 * unit - 1), fill=MARK)
    return im

frames = {16: tile(16, 1, 4, 3), 32: tile(32, 2, 9, 7), 48: tile(48, 3, 13, 10)}
frames[48].save(os.path.join(ROOT, "apps/web/app/favicon.ico"), sizes=[(16, 16), (32, 32), (48, 48)],
                append_images=[frames[16], frames[32]])
print("wrote apps/web/app/favicon.ico")

"""Writes every logo SVG into /brand. Run: python brand/source/final.py"""
import os, sys
sys.path.insert(0, os.path.dirname(__file__))
from build import ROOT, lockup, mark_body, svg

OUT = os.path.join(ROOT, "brand")
os.makedirs(OUT, exist_ok=True)
CARBON, PAPER, MARK = "#222221", "#EEEBE3", "#FFE14D"
LOCK = dict(weight="SemiBold", k=0.66, gap=2.2, tracking=-12)

def write(name, text):
    open(os.path.join(OUT, name), "w").write(text + "\n")

# Mark: 7×9 units, padded by the clear space (1 unit) only in the files that ask for it.
write("silmas-mark.svg", svg("0 0 7 9", mark_body(CARBON, CARBON)))
write("silmas-mark-reverse.svg", svg("0 0 7 9", mark_body(PAPER, MARK)))

vb, body, W = lockup(ink=CARBON, **LOCK)
write("silmas-logo.svg", svg(vb, body))
vb2, body2, _ = lockup(ink=PAPER, caret=MARK, **LOCK)
write("silmas-logo-reverse.svg", svg(vb2, body2))

def tile(size_units, radius, ox, oy, bleed=False):
    r = 0 if bleed else radius
    return (f'<rect width="{size_units}" height="{size_units}" rx="{r}" fill="{CARBON}"/>' +
            mark_body(PAPER, MARK, ox, oy))

# App icon: 14-unit tile, mark centred with 18% padding.
write("silmas-app-icon.svg", svg("0 0 14 14", tile(14, 3.1, 3.5, 2.5)))
# Full-bleed square for platforms that apply their own mask (iOS, Android).
write("silmas-app-icon-square.svg", svg("0 0 14 14", tile(14, 0, 3.5, 2.5, bleed=True)))
# Favicon: tighter 12-unit tile so the stroke stays above a pixel at 16px.
fav = svg("0 0 13 13", tile(13, 2.8, 3, 2))
write("silmas-favicon.svg", fav)
print("wrote", sorted(f for f in os.listdir(OUT) if f.endswith(".svg")))

"""Shared pieces for the Silmas logo files: the mark and the outlined lockup."""
import glob, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from wordmark import wordmark

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
# Geist ships with the `geist` package that apps/web installs.
FONT = sorted(glob.glob(os.path.join(ROOT, "node_modules/.pnpm/geist@*/node_modules/geist/dist/fonts/geist-sans")))[-1]

# The mark, on a 7×9 grid with a 1-unit stroke: one squared path traced from
# the top hook to the bottom hook, ending at a cursor block in the lower counter.
from cells import grid, outline
TRACE = outline(grid(5))
CARET = (3, 6, 1, 1)

def mark_body(ink, caret, ox=0.0, oy=0.0):
    x, y, w, h = CARET
    g = f'<g transform="translate({ox:g} {oy:g})">' if (ox or oy) else "<g>"
    return (g +
            f'<path d="{TRACE}" fill="{ink}"/>'
            f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{caret}"/></g>')

def lockup(weight="Medium", k=0.62, gap=2.2, square_dot=True, ink="#222221", caret=None, tracking=-12, pad=0):
    caret = caret or ink
    wm = wordmark(f"{FONT}/Geist-{weight}.ttf", tracking=tracking, square_dot=square_dot)
    H = 9.0
    sc = k * H / wm["cap"]                    # font units -> mark units
    top = (H - k * H) / 2                     # cap block centred on the mark
    base = top + k * H
    tx = 7 + gap
    W = tx + wm["width"] * sc
    dot = ""
    if wm["dot"]:
        dx, dy, ds, _ = wm["dot"]
        dot = f'<rect x="{tx + dx*sc:.4f}" y="{base - (dy+ds)*sc:.4f}" width="{ds*sc:.4f}" height="{ds*sc:.4f}" fill="{caret}"/>'
    body = (mark_body(ink, caret) +
            f'<path transform="translate({tx:.4f} {base:.4f}) scale({sc:.6f})" d="{wm["d"]}" fill="{ink}"/>' + dot)
    vb = f"{-pad:g} {-pad:g} {W + 2*pad:.4f} {H + 2*pad:g}"
    return vb, body, W

def svg(vb, body, title="Silmas", h=None):
    hh = f' height="{h}"' if h else ""
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vb}"{hh} role="img" aria-label="{title}"><title>{title}</title>{body}</svg>'

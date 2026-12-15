"""Outline "Silmas" in Geist with harfbuzz shaping; optional square i-dot."""
import sys, json
import uharfbuzz as hb
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.transformPen import TransformPen

def contours(glyphset, name):
    rec = DecomposingRecordingPen(glyphset)
    glyphset[name].draw(rec)
    out, cur = [], []
    for op, args in rec.value:
        cur.append((op, args))
        if op in ("closePath", "endPath"):
            out.append(cur); cur = []
    return out

def bounds(glyphset, cont):
    bp = BoundsPen(glyphset)
    for op, args in cont: getattr(bp, op)(*args)
    return bp.bounds

def wordmark(fontpath, text="Silmas", tracking=0, square_dot=False):
    blob = hb.Blob.from_file_path(fontpath)
    face = hb.Face(blob); font = hb.Font(face)
    buf = hb.Buffer(); buf.add_str(text); buf.guess_segment_properties()
    hb.shape(font, buf, {"kern": True, "liga": False})
    tt = TTFont(fontpath); gs = tt.getGlyphSet(); order = tt.getGlyphOrder()
    upm = tt["head"].unitsPerEm
    cap = tt["OS/2"].sCapHeight
    x = 0; paths = []; dot = None
    for i, (info, pos) in enumerate(zip(buf.glyph_infos, buf.glyph_positions)):
        name = order[info.codepoint]
        cs = contours(gs, name)
        is_i = square_dot and text[info.cluster] == "i"
        stem = [bounds(gs, c) for c in cs if bounds(gs, c)[1] < cap * 0.7] if is_i else []
        for c in cs:
            b = bounds(gs, c)
            if is_i and b and b[1] > cap * 0.7:
                # square dot: as wide as the stem, centred on it, top kept where the round dot's was
                sb = stem[0]; size = sb[2] - sb[0]
                dot = (sb[0] + x + pos.x_offset, b[3] - size, size, size)  # font units, y up
                continue
            sp = SVGPathPen(gs)
            tp = TransformPen(sp, (1, 0, 0, -1, x + pos.x_offset, 0))
            for op, args in c: getattr(tp, op)(*args)
            paths.append(sp.getCommands())
        x += pos.x_advance + (tracking if i < len(text) - 1 else 0)
    return {"d": " ".join(paths), "width": x, "cap": cap, "upm": upm, "dot": dot,
            "xheight": tt["OS/2"].sxHeight}

if __name__ == "__main__":
    print(json.dumps(wordmark(sys.argv[1], tracking=int(sys.argv[2]), square_dot=sys.argv[3] == "1"))[:300])

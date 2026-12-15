"""The mark as filled cells on a 7×9 grid, outlined into one seamless path."""
def grid(top_hook_from=5):
    rows = [
        "1111111",
        "1000001",
        "1" + "0" * (top_hook_from - 1) + "1" * (7 - top_hook_from),
        "1000000",
        "1111111",
        "0000001",
        "1100001",   # bottom hook; the cursor block is drawn separately
        "1000001",
        "1111111",
    ]
    return [[c == "1" for c in r] for r in rows]

def outline(cells):
    h, w = len(cells), len(cells[0])
    on = lambda x, y: 0 <= x < w and 0 <= y < h and cells[y][x]
    edges = {}
    for y in range(h):
        for x in range(w):
            if not on(x, y): continue
            # clockwise edges (screen coordinates) where the neighbour is empty
            if not on(x, y - 1): edges[(x, y)] = (x + 1, y)
            if not on(x + 1, y): edges[(x + 1, y)] = (x + 1, y + 1)
            if not on(x, y + 1): edges[(x + 1, y + 1)] = (x, y + 1)
            if not on(x - 1, y): edges[(x, y + 1)] = (x, y)
    loops = []
    while edges:
        start, nxt = next(iter(edges.items()))
        pts = [start]; del edges[start]; cur = nxt
        while cur != start:
            pts.append(cur); cur = edges.pop(cur)
        # drop collinear points
        simp = [p for i, p in enumerate(pts)
                if not ((pts[i-1][0] == p[0] == pts[(i+1) % len(pts)][0]) or (pts[i-1][1] == p[1] == pts[(i+1) % len(pts)][1]))]
        loops.append(simp)
    return " ".join("M" + " L".join(f"{x} {y}" for x, y in l) + "Z" for l in loops)

if __name__ == "__main__":
    print(outline(grid()))

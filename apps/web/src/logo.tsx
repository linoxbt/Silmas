/** A 7×7 pixel spiral: the request log from the landing page, at icon size. */
const SPIRAL = ["1111111", "1000001", "1011101", "1010101", "1010001", "1011111", "1000000"];

export function Logo() {
  return (
    <svg className="logo" viewBox="0 0 7 7" width="18" height="18" aria-hidden="true" shapeRendering="crispEdges">
      {SPIRAL.flatMap((row, y) => [...row].map((c, x) => (c === "1" ? <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" /> : null)))}
    </svg>
  );
}

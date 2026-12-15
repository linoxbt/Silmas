/**
 * The Silmas mark: one squared stroke traced through a 7×9 grid, ending at a
 * cursor block in the lower counter. The cursor takes --logo-caret, so it can
 * turn highlighter yellow on dark surfaces. Source files live in /brand.
 */
const TRACE = "M0 0H7V3H5V2H6V1H1V4H7V9H0V6H2V7H1V8H6V5H0Z";

export function Logo({ size = 18 }: { size?: number }) {
  return (
    <svg className="logo" viewBox="0 0 7 9" width={(size * 7) / 9} height={size} aria-hidden="true">
      <path d={TRACE} />
      <rect className="logo-caret" x="3" y="6" width="1" height="1" />
    </svg>
  );
}

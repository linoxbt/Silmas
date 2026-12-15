/**
 * One-sided Fisher exact test on a 2x2 table of pass/fail counts (spec 6.7, A3).
 *
 *            pass        fail
 * baseline   basePass    baseN - basePass
 * head       headPass    headN - headPass
 *
 * `fisherLower` is P(head passes <= observed) under the null of equal pass rates: small when the head
 * passes significantly less than the baseline. `fisherUpper` is the mirror, for improvements.
 */
const logFactCache: number[] = [0];
function logFact(n: number): number {
  for (let i = logFactCache.length; i <= n; i++) logFactCache[i] = logFactCache[i - 1]! + Math.log(i);
  return logFactCache[n]!;
}

const logChoose = (n: number, k: number) => logFact(n) - logFact(k) - logFact(n - k);

/** Hypergeometric probability that the head gets exactly `k` of the `passes` total passes. */
function hyper(k: number, baseN: number, headN: number, passes: number) {
  return Math.exp(logChoose(headN, k) + logChoose(baseN, passes - k) - logChoose(baseN + headN, passes));
}

function check(basePass: number, baseN: number, headPass: number, headN: number) {
  for (const [v, max] of [
    [basePass, baseN],
    [headPass, headN],
  ] as const) {
    if (!Number.isInteger(v) || !Number.isInteger(max) || v < 0 || v > max) throw new RangeError(`invalid counts ${v}/${max}`);
  }
}

export function fisherLower(basePass: number, baseN: number, headPass: number, headN: number): number {
  check(basePass, baseN, headPass, headN);
  if (!baseN || !headN) return 1;
  const passes = basePass + headPass;
  const lo = Math.max(0, passes - baseN);
  let p = 0;
  for (let k = lo; k <= headPass; k++) p += hyper(k, baseN, headN, passes);
  return Math.min(1, p);
}

export function fisherUpper(basePass: number, baseN: number, headPass: number, headN: number): number {
  check(basePass, baseN, headPass, headN);
  if (!baseN || !headN) return 1;
  const passes = basePass + headPass;
  const hi = Math.min(headN, passes);
  let p = 0;
  for (let k = headPass; k <= hi; k++) p += hyper(k, baseN, headN, passes);
  return Math.min(1, p);
}

/**
 * Exact integer form of "the head rate dropped by at least minDropPct points" (A3):
 * (basePass * headN - headPass * baseN) * 100 >= minDropPct * baseN * headN.
 * minDropPct may be fractional; it is scaled to avoid floating point in the comparison.
 */
export function dropsAtLeast(basePass: number, baseN: number, headPass: number, headN: number, minDropPct: number) {
  const scale = 1000;
  const lhs = BigInt(basePass * headN - headPass * baseN) * 100n * BigInt(scale);
  const rhs = BigInt(Math.round(minDropPct * scale)) * BigInt(baseN) * BigInt(headN);
  return lhs >= rhs;
}

export const dropPoints = (basePass: number, baseN: number, headPass: number, headN: number) =>
  baseN && headN ? (100 * (basePass * headN - headPass * baseN)) / (baseN * headN) : 0;

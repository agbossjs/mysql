/**
 * Two texts in the order the tables' keys compare (`utf8mb4_0900_bin`: by code point), not
 * JavaScript's UTF-16 order — two writers that lock rows in this order never deadlock.
 */
export function byCodePoint(left: string, right: string): number {
  const [a, b] = [Array.from(left), Array.from(right)];
  const shared = Math.min(a.length, b.length);
  for (let at = 0; at < shared; at += 1) {
    const difference = (a[at]?.codePointAt(0) ?? 0) - (b[at]?.codePointAt(0) ?? 0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

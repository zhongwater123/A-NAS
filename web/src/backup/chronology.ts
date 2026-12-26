// The server emits UTC RFC3339Nano timestamps. A whole second ends in Z,
// which sorts after a fractional second in the same second. Compare seconds
// first and right-pad the fractional digits to retain nanosecond precision.
export function compareInstant(a: string, b: string): number {
  if (a === b) return 0;
  const aSecond = a.slice(0, 19);
  const bSecond = b.slice(0, 19);
  if (aSecond !== bSecond) return aSecond < bSecond ? -1 : 1;
  const aFraction = a.slice(20, -1).padEnd(9, "0");
  const bFraction = b.slice(20, -1).padEnd(9, "0");
  return aFraction < bFraction ? -1 : aFraction > bFraction ? 1 : 0;
}

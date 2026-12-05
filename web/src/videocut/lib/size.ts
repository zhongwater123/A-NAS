// megabytes is a file's size as the film page says it, in decimal megabytes
// (10^6 bytes) as the PRD and the prototype write it: 212 MB. One decimal
// under 10 MB, so a small film is not 0 MB. Not the desktop's formatBytes,
// which counts in 1024s and writes MiB.
const MEGABYTE = 1_000_000;
const whole = new Intl.NumberFormat("zh-CN", { style: "unit", unit: "megabyte", maximumFractionDigits: 0 });
const tenths = new Intl.NumberFormat("zh-CN", { style: "unit", unit: "megabyte", maximumFractionDigits: 1 });

export function megabytes(bytes: number): string {
  const size = bytes / MEGABYTE;
  return (size < 10 ? tenths : whole).format(size);
}

const twoDigits = new Intl.NumberFormat("zh-CN", { minimumIntegerDigits: 2, useGrouping: false });

// clock is a time in the film as minutes and seconds, as the timeline shows
// it: 0:04, 1:15. Not Intl.DurationFormat: its digital style writes 00:04,
// and it is newer than the ES2023 the web build targets.
export const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${twoDigits.format(Math.floor(seconds % 60))}`;

// knownLength is a film's length from the work's settings: 0, or none, is
// not known yet (the song not cut to it yet), as the prepare page reads it.
export const knownLength = (seconds: number | undefined) => seconds || undefined;

// timecode is the player's time to a tenth of a second, as clock writes the
// rest: 0:32.4, 1:05.0. Tenths are cut, not rounded, so 0:59.96 is not 1:00.0.
export function timecode(seconds: number): string {
  const tenths = Math.floor(Math.max(seconds, 0) * 10 + 1e-6);
  return `${clock(Math.floor(tenths / 10))}.${tenths % 10}`;
}

const secondsFormat = new Intl.NumberFormat("zh-CN", { style: "unit", unit: "second", maximumFractionDigits: 1 });

// duration is a length in seconds as words: 2秒, 1.5秒.
export const duration = (seconds: number) => secondsFormat.format(seconds);

// inLocalOffset is at as RFC 3339 in the browser's own offset at that
// moment, as the server reads a file's takenAt: 2026-09-29T15:06:23+08:00.
// Not Intl: none of its formats writes RFC 3339 with the offset.
export function inLocalOffset(at: Date): string {
  const offset = -at.getTimezoneOffset();
  const local = new Date(at.getTime() + offset * 60_000).toISOString().slice(0, 19);
  const hours = twoDigits.format(Math.trunc(Math.abs(offset) / 60));
  const minutes = twoDigits.format(Math.abs(offset) % 60);
  return `${local}${offset < 0 ? "-" : "+"}${hours}:${minutes}`;
}

// v1.12 shows hundredths on the monitor and a zero-padded ruler.
export const filmClock = (seconds: number) => clock(seconds).padStart(5, "0");
export function filmPosition(seconds: number) {
  const ticks = Math.floor(Math.max(seconds, 0) * 100 + 1e-6);
  return filmClock(Math.floor(ticks / 100)) + "." + twoDigits.format(ticks % 100);
}

const twoDigits = new Intl.NumberFormat("zh-CN", { minimumIntegerDigits: 2, useGrouping: false });

// clock is a time in the film as minutes and seconds, as the timeline shows
// it: 0:04, 1:15. Not Intl.DurationFormat: its digital style writes 00:04,
// and it is newer than the ES2023 the web build targets.
export const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${twoDigits.format(Math.floor(seconds % 60))}`;

const secondsFormat = new Intl.NumberFormat("zh-CN", { style: "unit", unit: "second", maximumFractionDigits: 1 });

// duration is a length in seconds as words: 2秒, 1.5秒.
export const duration = (seconds: number) => secondsFormat.format(seconds);

// Dates are local calendar dates; durations use elapsed milliseconds. Keep
// that distinction across midnight and daylight-saving changes.
export type TimeValue = string | number | Date;
const minute = 60_000;
const day = 86_400_000;
const relativeFormats = {
  always: new Intl.RelativeTimeFormat("zh-CN", { numeric: "always" }),
  auto: new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" }),
};

// A caller with a batch of dates can reuse the layouts within its own scope.
// A new scope picks up the local time zone without affecting other callers.
export function createDateFormatter() {
  let formats: Map<string, Intl.DateTimeFormat> | undefined;
  return (date: Date, options: Intl.DateTimeFormatOptions): string => {
    if (!Number.isFinite(date.getTime())) return "—";
    const dateFormats = (formats ??= new Map<string, Intl.DateTimeFormat>());
    const key = JSON.stringify(options);
    let formatter = dateFormats.get(key);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat("zh-CN", options);
      dateFormats.set(key, formatter);
    }
    return formatter.format(date);
  };
}

const formatSharedDate = createDateFormatter();

export function formatDate(value: TimeValue, options: Intl.DateTimeFormatOptions = {}): string {
  return formatSharedDate(new Date(value), options);
}

const position = new Intl.DurationFormat("zh-CN", { style: "digital", hoursDisplay: "auto" });

// formatPosition shows seconds into a film or song as 00:04, or 1:02:05 past
// an hour; a fraction of a second is dropped, as a player's clock does.
export function formatPosition(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return position.format({
    hours: Math.floor(whole / 3600),
    minutes: Math.floor((whole % 3600) / 60),
    seconds: whole % 60,
  });
}

export function formatClock(value: TimeValue, seconds = false): string {
  return formatDate(value, {
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
    hourCycle: "h23",
  });
}

export function calendarDays(value: TimeValue, now: TimeValue = Date.now()): number {
  const ordinal = (input: TimeValue) => {
    const date = new Date(input);
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  };
  return (ordinal(value) - ordinal(now)) / day;
}

// Date-only values (YYYY-MM-DD) name a local calendar day. new Date() would
// read them as midnight UTC, a day early west of Greenwich.
export function dateOnly(value: string): Date {
  const [year, month, dayOfMonth] = value.split("-").map(Number);
  return new Date(year, month - 1, dayOfMonth);
}

// isoDate is the local calendar day of a moment as YYYY-MM-DD.
export function isoDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function today(): string {
  return isoDate(new Date());
}

// daysUntil counts calendar days from today to a date-only value: 1 tomorrow,
// 0 today, -1 yesterday.
export function daysUntil(value: string, now: TimeValue = Date.now()): number {
  return calendarDays(dateOnly(value), now);
}

// dueText says how far off a date-only due date is: “还有 3 天”, “今天截止” or
// “已过期 2 天”, short enough to sit beside a title of ten characters.
export function dueText(due: string, now: TimeValue = Date.now()): string {
  const days = daysUntil(due, now);
  if (days > 0) return `还有 ${days} 天`;
  if (days === 0) return "今天截止";
  return `已过期 ${-days} 天`;
}

// dayLabel is a date-only value as “11月20日”, with the year when it is not
// this year's.
export function dayLabel(value: string, now: TimeValue = Date.now()): string {
  return calendarDate(dateOnly(value), now);
}

// untilNextDay is how long it is from now until a little after the next local
// midnight, when date-only values move a day closer.
export function untilNextDay(now: TimeValue = Date.now(), after = minute): number {
  const date = new Date(now);
  const midnight = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
  return midnight.getTime() - date.getTime() + after;
}

// aboutDuration says how long is left: “约 10 分钟”, “约 1 小时 30 分钟”. It
// rounds up to whole minutes before splitting them, so that a minute short of
// two hours does not read “1 小时 60 分钟”.
export function aboutDuration(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  if (minutes < 60) return `约 ${minutes} 分钟`;
  const rest = minutes % 60;
  return `约 ${Math.floor(minutes / 60)} 小时${rest ? ` ${rest} 分钟` : ""}`;
}

export function calendarDate(value: TimeValue, now: TimeValue = Date.now(), weekday?: "short" | "long"): string {
  const date = new Date(value);
  const label = formatDate(date, {
    ...(date.getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}),
    month: "long",
    day: "numeric",
  });
  if (label === "—") return label;
  return weekday ? `${label} ${formatDate(date, { weekday })}` : label;
}

// Spacing is a product typography choice; Intl supplies every unit and tense.
export function relativeUnit(
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  numeric: "auto" | "always" = "always",
): string {
  if (!Number.isFinite(value)) return "—";
  return relativeFormats[numeric]
    .formatToParts(value, unit)
    .map(
      (part, index, parts) => part.value + (part.type === "integer" && parts[index + 1]?.type === "literal" ? " " : ""),
    )
    .join("");
}

export function calendarLabel(value: TimeValue, now: TimeValue = Date.now(), weekday?: "short" | "long"): string {
  const days = calendarDays(value, now);
  return Math.abs(days) <= 1 ? relativeUnit(days, "day", "auto") : calendarDate(value, now, weekday);
}

export function calendarMoment(value: TimeValue, now: TimeValue = Date.now()): string {
  if (!Number.isFinite(new Date(value).getTime())) return "—";
  return `${calendarLabel(value, now)} ${formatClock(value)}`;
}

export function relativeTime(
  value: TimeValue,
  now: TimeValue = Date.now(),
  options: {
    dateAfterDays?: number;
    withTime?: boolean;
  } = {},
): string {
  const elapsed = new Date(value).getTime() - new Date(now).getTime();
  if (!Number.isFinite(elapsed)) return "—";
  if (Math.abs(elapsed) < minute) return "刚刚";
  if (Math.abs(elapsed) >= (options.dateAfterDays ?? 30) * day) {
    return options.withTime ? calendarMoment(value, now) : calendarDate(value, now);
  }
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ...(options.dateAfterDays === Infinity
      ? ([
          ["year", 365 * day],
          ["month", 30 * day],
          ["week", 7 * day],
        ] as [Intl.RelativeTimeFormatUnit, number][])
      : []),
    ["day", day],
    ["hour", 60 * minute],
    ["minute", minute],
  ];
  for (const [unit, size] of steps) {
    // Elapsed units are not calendar offsets: 48 hours can span three midnights.
    if (Math.abs(elapsed) >= size) return relativeUnit(Math.trunc(elapsed / size), unit);
  }
  return "刚刚";
}

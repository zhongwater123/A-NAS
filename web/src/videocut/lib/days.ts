// Days of a trip as the pages show them (docs/specs/venus-start-prepare.md,
// 作品): a file's day is the date of its takenAt, which the browser wrote in
// the offset where it was shot (lib/localRead.ts), so it is that place's
// day. The server names projects by the same rule (domain.VenusName); this
// is for the start page's list before there is a project.
import { messages } from "../ui/messages";

/** The day a file was shot, as 2026-11-02; undefined without a time. */
export const dayOf = (takenAt: string | undefined) =>
  takenAt && /^\d{4}-\d\d-\d\d/.test(takenAt) ? takenAt.slice(0, 10) : undefined;

// knownDays are the days of takenAt that have one, each once, in order.
const knownDays = (takenAt: readonly (string | undefined)[]) =>
  [...new Set(takenAt.map(dayOf).filter((day): day is string => day !== undefined))].sort();

// shortDay writes a day of days without its year when they are all of one.
const shortDay = (days: readonly string[]) => (day: string) =>
  days[0].slice(0, 4) === days[days.length - 1].slice(0, 4) ? day.slice(5) : day;

/** 11-02至11-07·6天, 11-02·1天, with years where the days cross one, or 未知日期. */
export function daysName(takenAt: readonly (string | undefined)[]): string {
  const days = knownDays(takenAt);
  if (days.length === 0) return messages.unknownDay;
  const first = days[0];
  const last = days[days.length - 1];
  const short = shortDay(days);
  const count = messages.dayCount(days.length);
  return first === last ? `${short(first)}·${count}` : `${messages.dayRange(short(first), short(last))}·${count}`;
}

/** Each day apart: 11-02、11-03, with years where the days cross one, 未知日期 last (已添加N段，归入 日期). */
export function daysList(takenAt: readonly (string | undefined)[]): string {
  const days = knownDays(takenAt);
  const named = days.length === 0 ? [] : days.map(shortDay(days));
  if (takenAt.some((at) => dayOf(at) === undefined)) named.push(messages.unknownDay);
  return messages.dayList(named);
}

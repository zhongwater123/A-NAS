import type { FeedbackItem } from "./api";

export type Filter = "open" | "resolved" | "all";
type DatedItem = Pick<FeedbackItem, "createdAt" | "resolved" | "resolvedAt">;

// Open items newest first; handled ones by when they were handled.
export function orderFeedback<T extends DatedItem>(items: readonly T[], filter: Filter): T[] {
  const dated = items.map((item) => {
    const at = filter !== "open" && item.resolved && item.resolvedAt ? item.resolvedAt : item.createdAt;
    // Date.parse accepts stray numbers as years. Require a date-time prefix
    // and parse the original timestamp before picking up sub-millisecond digits.
    const millis = /^\d{4}-\d{2}-\d{2}T/i.test(at) ? Date.parse(at) : NaN;
    if (!Number.isFinite(millis)) return { item, millis: -Infinity, nanos: 0 };
    const remainder = /\.\d{3}(\d{1,6})/.exec(at);
    const nanos = remainder ? Number(remainder[1].padEnd(6, "0")) : 0;
    return { item, millis, nanos };
  });
  dated.sort((a, b) => {
    if (filter === "all" && a.item.resolved !== b.item.resolved) return a.item.resolved ? 1 : -1;
    return a.millis === b.millis ? b.nanos - a.nanos : b.millis - a.millis;
  });
  return dated.map(({ item }) => item);
}

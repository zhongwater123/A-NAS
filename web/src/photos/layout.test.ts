import { describe, expect, it } from "vitest";

import { asset } from "../test/handlers/photos";
import {
  assetAspect,
  type Entry,
  flatEntries,
  justify,
  type MonthState,
  type Split,
  tileGap,
  timelineEntries,
} from "./layout";
import { dayLabel } from "./model";

const photo = (id: string, day = "2026-05-02", width = 4000, height = 3000) =>
  asset(id, { takenAt: `${day}T08:00:00Z`, width, height });
const photos = ["a", "b", "c", "d", "e"].map((id) => photo(id));

// written writes entries down: the photos of a row, any other by its kind and title.
const written = (entries: Entry[]) =>
  entries.map((entry) =>
    entry.kind === "row"
      ? entry.boxes.map((box) => box.item.id).join("")
      : entry.kind === "divider"
        ? `— ${entry.title}`
        : entry.kind,
  );

it("fills each row to the width and keeps every photo's shape, but for slivers", () => {
  const mixed = Array.from({ length: 9 }, (_, n) =>
    n % 3 ? photo(`p${n}`) : photo(`p${n}`, "2026-05-02", 3000, 4000),
  );
  const rows = justify(mixed, assetAspect, 900, 180);
  expect(rows.flatMap((row) => row.boxes).map((box) => box.item)).toEqual(mixed);
  for (const { boxes } of rows.slice(0, -1)) {
    const last = boxes.at(-1)!;
    expect(boxes[0].left).toBe(0);
    expect(boxes[1].left - boxes[0].width).toBeCloseTo(tileGap, 0);
    expect(Math.round(last.left + last.width)).toBe(900);
    for (const box of boxes) expect(box.width / box.height).toBeCloseTo(assetAspect(box.item), 1);
  }
  const shapes = [photo("wide", "2026-05-02", 12_000, 1000), photo("unknown", "2026-05-02", 0, 0)];
  expect(shapes.map(assetAspect)).toEqual([3, 1]);
});

describe("the timeline", () => {
  it("heads months and days, and holds months not loaded open by their size", () => {
    const now = new Date("2026-10-10T08:00:00Z");
    const may = [photo("a"), photo("b"), photo("c", "2026-05-01")];
    const months = [
      { month: "2026-05", photos: 3, videos: 0 },
      { month: "2025-12", photos: 40, videos: 0 },
    ];
    const entries = timelineEntries(months, new Map([["2026-05", { assets: may }]]), [], 900, 180, now);
    expect(written(entries)).toEqual(["month", "day", "ab", "day", "c", "month", "placeholder"]);
    // The floating date of a row is its day.
    const [second, first] = [may[0], may[2]].map((day) => dayLabel(new Date(day.takenAt!), now));
    expect(entries.map((entry) => entry.label)).toEqual([
      "2026年5月",
      second,
      second,
      first,
      first,
      "2025年12月",
      "2025年12月",
    ]);
    expect(entries.at(-1)!.size).toBeGreaterThan(180 * 3);
    // A month half read keeps the height it was given, so that nothing below it jumps.
    const height = (state: MonthState) =>
      timelineEntries(months.slice(1), new Map([["2025-12", state]]), [], 900, 180, now)
        .map((entry) => entry.size)
        .reduce((sum, size) => sum + size);
    expect(height({ assets: may, progress: { state: "loading" } })).toBe(height({}));
  });

  it("puts uploads first and leaves out months that emptied", () => {
    const entries = timelineEntries(
      [{ month: "2026-05", photos: 1, videos: 0 }],
      new Map([["2026-05", { assets: [] }]]),
      [{ key: "upload-1", name: "new.jpg", url: "blob:1", aspect: 1.5, progress: 0.5, state: "uploading" }],
      900,
      180,
    );
    expect(written(entries)).toEqual(["heading", "pending"]);
    expect(entries[0]).toMatchObject({ detail: "正在上传 1 张" });
  });
});

const split = (at: number, title: string): Split => ({ at, title, text: "" });
it.each<{ when: string; splits: Split[]; footer?: string; lists: string[]; labels: string[] }>([
  { when: "more to load", splits: [], footer: "more:p2", lists: ["abcde", "more"], labels: ["", ""] },
  { when: "nothing more", splits: [], lists: ["abcde", "end"], labels: ["", ""] },
  {
    when: "two groups, in either order",
    splits: [split(3, "相关度较低"), split(1, "文字匹配")],
    lists: ["a", "— 文字匹配", "bc", "— 相关度较低", "de", "end"],
    labels: ["", "", "文字匹配", "", "相关度较低", ""],
  },
  {
    when: "a group from the start, and two at one place, the last standing",
    splits: [split(0, "文字匹配"), split(3, "相关度较低"), split(3, "其他")],
    lists: ["— 文字匹配", "abc", "— 其他", "de", "end"],
    labels: ["", "文字匹配", "", "其他", ""],
  },
  {
    when: "a group whose photos are not loaded",
    splits: [split(5, "相关度较低")],
    footer: "more:p2",
    lists: ["abcde", "more"],
    labels: ["", ""],
  },
])("lays out a list with $when", ({ splits, footer, lists, labels }) => {
  const entries = flatEntries(photos, 2000, 180, footer, "以上是相关度较高的照片", splits);
  expect(written(entries)).toEqual(lists);
  // Rows float the title of their group while they scroll by.
  expect(entries.map((entry) => entry.label)).toEqual(labels);
});

it("ends an empty list without a note", () => {
  expect(flatEntries([], 900, 180, undefined, "以上是相关度较高的照片")).toEqual([]);
});

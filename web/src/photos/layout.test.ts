import { describe, expect, it } from "vitest";

import type { PhotoAsset } from "./api";
import { assetAspect, createTimelineProjector, flatEntries, justify, tileGap, timelineEntries } from "./layout";
import { dayLabel } from "./model";

const photo = (id: string, takenAt: string, width = 4000, height = 3000): PhotoAsset => ({
  id,
  libraryId: "library:mine",
  name: `${id}.jpg`,
  mediaType: "image/jpeg",
  sizeBytes: 1,
  uploadedBy: "user:alice",
  importedAt: "2026-10-08T09:00:00Z",
  takenAt,
  width,
  height,
  thumbnail: "ready",
});

describe("justify", () => {
  it("fills each row to the width and keeps every photo's shape", () => {
    const photos = Array.from({ length: 9 }, (_, index) =>
      photo(`p${index}`, "2026-05-01T08:00:00Z", index % 3 ? 4000 : 3000, index % 3 ? 3000 : 4000),
    );
    const rows = justify(photos, assetAspect, 900, 180);
    expect(rows.flatMap((row) => row.boxes).map((box) => box.item.id)).toEqual(photos.map((item) => item.id));
    for (const row of rows.slice(0, -1)) {
      const last = row.boxes.at(-1)!;
      expect(Math.round(last.left + last.width)).toBe(900);
      for (const box of row.boxes) expect(box.width / box.height).toBeCloseTo(assetAspect(box.item), 1);
    }
    expect(rows[1].boxes[0].left).toBe(0);
    expect(rows[0].boxes[1].left - rows[0].boxes[0].width).toBeCloseTo(tileGap, 0);
  });

  it("keeps panoramas from turning a row into a sliver", () => {
    expect(assetAspect(photo("wide", "", 12000, 1000))).toBe(3);
    expect(assetAspect(photo("unknown", "", 0, 0))).toBe(1);
  });
});

describe("timelineEntries", () => {
  it("heads months and days, and holds unloaded months open by their size", () => {
    const may = [
      photo("a", "2026-05-02T08:00:00Z"),
      photo("b", "2026-05-02T07:00:00Z"),
      photo("c", "2026-05-01T08:00:00Z"),
    ];
    const now = new Date("2026-10-10T08:00:00Z");
    const entries = timelineEntries(
      [
        { month: "2026-05", photos: 3, videos: 0 },
        { month: "2025-12", photos: 40, videos: 0 },
      ],
      new Map([["2026-05", { assets: may }]]),
      [],
      900,
      180,
      now,
    );
    expect(entries.map((entry) => entry.kind)).toEqual(["month", "day", "row", "day", "row", "month", "placeholder"]);
    expect(entries[0].label).toBe("2026年5月");
    expect(entries[1].kind === "day" && entries[1].ids).toEqual(["a", "b"]);
    expect(entries[1].label).toBe(dayLabel(new Date("2026-05-02T08:00:00Z"), now));
    // The floating date of a row is its day.
    expect(entries[2].label).toBe(entries[1].label);
    const placeholder = entries.at(-1)!;
    expect(placeholder.kind === "placeholder" && placeholder.month).toBe("2025-12");
    expect(placeholder.size).toBeGreaterThan(180 * 3);
  });

  it("puts uploads first and leaves out months that emptied", () => {
    const entries = timelineEntries(
      [{ month: "2026-05", photos: 1, videos: 0 }],
      new Map([["2026-05", { assets: [] }]]),
      [{ key: "upload-1", name: "new.jpg", url: "blob:1", aspect: 1.5, progress: 0.5, state: "uploading" }],
      900,
      180,
    );
    expect(entries.map((entry) => entry.kind)).toEqual(["heading", "pending"]);
    expect(entries[0].kind === "heading" && entries[0].detail).toBe("正在上传 1 张");
  });
});

describe("flatEntries", () => {
  it("asks for more while pages remain and ends with a note otherwise", () => {
    const photos = [photo("a", "2026-05-02T08:00:00Z")];
    expect(flatEntries(photos, 900, 180, "more:p2").at(-1)).toMatchObject({ key: "more:p2", kind: "more" });
    expect(flatEntries(photos, 900, 180, undefined, "以上是相关度较高的照片").at(-1)?.kind).toBe("end");
    expect(flatEntries([], 900, 180, undefined, "以上是相关度较高的照片")).toEqual([]);
  });

  it("starts the photos after a split on new rows behind a divider", () => {
    const photos = ["a", "b", "c", "d", "e"].map((id) => photo(id, "2026-05-02T08:00:00Z"));
    const split = { at: 2, title: "相关度较低", text: "差距较大" };
    const entries = flatEntries(photos, 2000, 180, "more:p2", "", [split]);
    expect(entries.map((entry) => entry.kind)).toEqual(["row", "divider", "row", "more"]);
    const ids = (entry: (typeof entries)[number]) =>
      entry.kind === "row" ? entry.boxes.map((box) => box.item.id) : [];
    expect(ids(entries[0])).toEqual(["a", "b"]);
    expect(ids(entries[2])).toEqual(["c", "d", "e"]);
    // Rows after the divider float its title while they scroll by.
    expect([entries[0].label, entries[2].label]).toEqual(["", "相关度较低"]);
    // A split at or past the loaded photos waits for them.
    expect(flatEntries(photos, 2000, 180, "more:p2", "", [{ ...split, at: 5 }]).map((entry) => entry.kind)).toEqual([
      "row",
      "more",
    ]);
  });

  it("heads a group in the middle and ends it, the last of splits at one place standing", () => {
    const photos = ["a", "b", "c", "d", "e"].map((id) => photo(id, "2026-05-02T08:00:00Z"));
    const texts = { at: 1, title: "照片中的文字匹配“发票”", text: "机器识别", group: "text" as const };
    const rest = { at: 3, title: "相关度较低", text: "差距较大" };
    const entries = flatEntries(photos, 2000, 180, undefined, "", [rest, texts]);
    expect(entries.map((entry) => entry.kind)).toEqual(["row", "divider", "row", "divider", "row"]);
    expect(entries.filter((entry) => entry.kind === "divider").map((entry) => entry.title)).toEqual([
      texts.title,
      rest.title,
    ]);
    expect(entries.map((entry) => entry.label)).toEqual(["", "", texts.title, "", rest.title]);
    // A group headed at the start has no rows before it; one that would end
    // where the next starts gives way to it.
    const at0 = flatEntries(photos, 2000, 180, undefined, "", [
      { ...texts, at: 0 },
      { ...rest, at: 3 },
      { ...texts, at: 3, title: "其他" },
    ]);
    expect(at0.map((entry) => entry.kind)).toEqual(["divider", "row", "divider", "row"]);
    expect(at0.filter((entry) => entry.kind === "divider").map((entry) => entry.title)).toEqual([texts.title, "其他"]);
  });
});

it("reuses only unchanged month layouts and retires old projection keys", () => {
  const months = [
    { month: "2026-05", photos: 2, videos: 0 },
    { month: "2026-04", photos: 3, videos: 0 },
  ];
  const may = { assets: [photo("may", "2026-05-02T08:00:00Z")] };
  const april = { assets: [photo("april", "2026-04-02T08:00:00Z")] };
  const loaded = new Map([
    ["2026-05", may],
    ["2026-04", april],
  ]);
  const now = new Date("2026-05-02T08:00:00Z");
  const project = createTimelineProjector();
  const old = project(months, loaded, [], 900, 180, now);
  const next = new Map(loaded).set("2026-04", { assets: [...april.assets, photo("new", "2026-04-01T08:00:00Z")] });
  const updated = project(months, next, [], 900, 180, now);
  expect(updated).toEqual(timelineEntries(months, next, [], 900, 180, now));
  expect(updated[1]).toBe(old[1]);
  expect(updated.find((entry) => entry.key === "month:2026-04")).not.toBe(
    old.find((entry) => entry.key === "month:2026-04"),
  );
  const tomorrow = new Date("2026-05-03T08:00:00Z");
  expect(project(months, next, [], 1000, 160, tomorrow)).toEqual(
    timelineEntries(months, next, [], 1000, 160, tomorrow),
  );
  project([months[1]], next, [], 1000, 160, tomorrow);
  const restored = project(months, next, [], 1000, 160, tomorrow);
  expect(restored).toEqual(timelineEntries(months, next, [], 1000, 160, tomorrow));
  expect(restored[1]).not.toBe(updated[1]);
});

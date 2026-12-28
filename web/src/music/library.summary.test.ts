import { describe, expect, it } from "vitest";

import type { Track } from "./api";
import { summary, totalDuration } from "./library";

function track(id: string, durationMs?: number): Track {
  return {
    id,
    spaceId: "example",
    folder: "",
    name: id,
    sizeBytes: 0,
    format: "mp3",
    title: id,
    albumId: "example",
    addedAt: "2026-07-01T00:00:00Z",
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}

describe("duration summary", () => {
  it("labels the known subtotal and counts only missing durations", () => {
    const tracks = [track("a", 25_000), track("b"), track("c", 35_000), track("d")];
    expect(totalDuration(tracks)).toBe(60_000);
    expect(summary(tracks)).toBe("4 首 · 已知时长 1 分钟 · 2 首时长未知");
  });

  it("distinguishes a known zero from a missing duration", () => {
    expect(summary([track("a"), track("b", 0)])).toBe("2 首 · 已知时长 0 秒 · 1 首时长未知");
  });

  it("marks the entire duration as unknown when all durations are missing", () => {
    expect(summary([track("a"), track("b")])).toBe("2 首 · 时长未知");
  });

  it("keeps the existing text for known durations, zero totals and empty lists", () => {
    expect(summary([track("a", 0), track("b", 27_000)])).toBe("2 首 · 27 秒");
    expect(summary([track("a", 0)])).toBe("1 首");
    expect(summary([])).toBe("0 首");
  });
});

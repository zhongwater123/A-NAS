import { describe, expect, it } from "vitest";

import { restoredSnapshotName } from "./format";

const createdAt = new Date(2026, 9, 12, 14, 30).toISOString();
const suffix = " 10-12 14.30";
const bytes = (value: string) => new TextEncoder().encode(value).length;

describe("restoredSnapshotName suggestions", () => {
  it.each(["计划", "定时快照", "备份 14.30"])("keeps ordinary titles unchanged: %s", (title) => {
    expect(restoredSnapshotName(title, createdAt)).toBe(title + suffix);
  });

  it("uses dots for title timestamps in the suggested label", () => {
    const title = "备份 14:30";
    expect(restoredSnapshotName(title, createdAt)).toBe("备份 14.30" + suffix);
    expect(title).toBe("备份 14:30");
  });

  it.each([
    ["字".repeat(85), "字".repeat(81)],
    ["🙂".repeat(63), "🙂".repeat(60)],
  ])("keeps a complete-code-point title prefix within 255 bytes", (title, expected) => {
    const suggestion = restoredSnapshotName(title, createdAt);
    expect(suggestion).toBe(expected + suffix);
    expect(bytes(suggestion)).toBeLessThanOrEqual(255);
  });

  it("keeps a label exactly at the byte limit", () => {
    const title = "a".repeat(255 - bytes(suffix));
    expect(restoredSnapshotName(title, createdAt)).toBe(title + suffix);
    expect(bytes(restoredSnapshotName(title, createdAt))).toBe(255);
  });
});

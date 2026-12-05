import { describe, expect, it } from "vitest";

import type { VideoCutProjectState } from "../../api.generated";
import { cutModeOf, hasFilm, isMaking, pageOf, statusOf } from "./pages";

describe("the page a project opens on", () => {
  // Every state of docs/specs/venus.md#作品状态机, with its page and view.
  const table: [VideoCutProjectState, "prepare" | "cut", string | undefined][] = [
    ["importing", "prepare", undefined],
    ["pending", "prepare", undefined],
    ["upload_interrupted", "prepare", undefined],
    ["uploading", "cut", "generating"],
    ["queued", "cut", "generating"],
    ["generating", "cut", "generating"],
    ["failed", "cut", "failed"],
    ["ready", "cut", "ready"],
    ["exporting", "cut", "exporting"],
    ["exported", "cut", "ready"],
  ];

  it.each(table)("%s opens the %s page", (state, page, mode) => {
    expect(pageOf(state)).toBe(page);
    if (mode) expect(cutModeOf(state)).toBe(mode);
  });

  it("keeps an interrupted upload this tab goes on with on the film page", () => {
    expect(pageOf("upload_interrupted", true)).toBe("cut");
    expect(cutModeOf("upload_interrupted")).toBe("generating");
    // Only the interruption: the others open where they always do.
    expect(pageOf("pending", true)).toBe("prepare");
  });

  it("tells a film being made from one that is there", () => {
    expect(table.filter(([state]) => hasFilm(state)).map(([state]) => state)).toEqual([
      "ready",
      "exporting",
      "exported",
    ]);
    expect((["generating", "failed", "ready", "exporting"] as const).filter(isMaking)).toEqual([
      "generating",
      "failed",
    ]);
  });

  it("labels the film page only while the film is made or failed: 导出中 is the export button's", () => {
    expect([statusOf("generating"), statusOf("failed"), statusOf("exporting"), statusOf("ready")]).toEqual([
      "generating",
      "failed",
      undefined,
      undefined,
    ]);
  });
});

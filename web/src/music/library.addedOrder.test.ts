import { describe, expect, it } from "vitest";

import type { Track } from "./api";
import { sortTracks } from "./library";

function track(id: string, addedAt: string): Track {
  return {
    id,
    spaceId: "example",
    folder: "",
    name: id,
    sizeBytes: 0,
    format: "mp3",
    title: id,
    albumId: "example",
    addedAt,
  };
}

describe("recently added text metadata", () => {
  const records = [
    track("fraction", "2026-07-01T00:00:00.100Z"),
    track("next", "2026-07-01T00:00:01Z"),
    track("whole", "2026-07-01T00:00:00Z"),
  ];

  it("sorts whole and fractional seconds chronologically ascending", () => {
    expect(sortTracks(records, "added").map((row) => row.id)).toEqual(["whole", "fraction", "next"]);
  });

  it("reverses exact chronological order descending without mutating input", () => {
    const before = [...records];
    expect(sortTracks(records, "added", true).map((row) => row.id)).toEqual(["next", "fraction", "whole"]);
    expect(records).toEqual(before);
  });

  it("preserves nanosecond precision and established reversed tie ordering", () => {
    const close = [
      track("later", "2026-07-01T00:00:00.000000002Z"),
      track("same-a", "2026-07-01T00:00:00.000000001Z"),
      track("same-b", "2026-07-01T00:00:00.000000001Z"),
      track("whole", "2026-07-01T00:00:00Z"),
    ];
    expect(sortTracks(close, "added").map((row) => row.id)).toEqual(["whole", "same-a", "same-b", "later"]);
    expect(sortTracks(close, "added", true).map((row) => row.id)).toEqual(["later", "same-b", "same-a", "whole"]);
  });

  it("preserves title, artist, album and duration ordering", () => {
    const rows = [
      { ...records[0]!, title: "B", artist: "B", album: "B", durationMs: 20 },
      { ...records[1]!, title: "A", artist: "A", album: "A", durationMs: 10 },
    ];
    for (const sort of ["title", "artist", "album", "duration"] as const) {
      expect(sortTracks(rows, sort).map((row) => row.id)).toEqual(["next", "fraction"]);
    }
  });
});

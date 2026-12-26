import { describe, expect, it } from "vitest";

import type { Track } from "./api";
import { buildIndex, sortAlbumsByAdded } from "./library";

function track(id: string, albumId: string, addedAt: string): Track {
  return {
    id,
    spaceId: "example",
    folder: "",
    name: id,
    sizeBytes: 0,
    format: "mp3",
    title: id,
    albumId,
    album: albumId,
    addedAt,
  };
}

describe("album added text metadata", () => {
  it("retains the original latest timestamp and orders albums independently of aggregation", () => {
    const tracks = [
      track("a0", "A", "2026-07-01T00:00:00Z"),
      track("a2", "A", "2026-07-01T00:00:00.2Z"),
      track("b1", "B", "2026-07-01T00:00:00.1Z"),
    ];
    const albums = buildIndex(tracks).albums;
    expect(albums.map((row) => row.addedAt)).toEqual(["2026-07-01T00:00:00.2Z", "2026-07-01T00:00:00.1Z"]);
    expect(sortAlbumsByAdded(albums).map((row) => row.id)).toEqual(["A", "B"]);
  });

  it("orders one-track albums at nanosecond precision and leaves the input unchanged", () => {
    const albums = buildIndex([
      track("a", "A", "2026-07-01T00:00:00Z"),
      track("b", "B", "2026-07-01T00:00:00.000000001Z"),
      track("c", "C", "2026-07-01T00:00:00.000000002Z"),
    ]).albums;
    const original = [...albums];
    expect(sortAlbumsByAdded(albums).map((row) => row.id)).toEqual(["C", "B", "A"]);
    expect(albums).toEqual(original);
  });

  it("keeps album ties in input order without rewriting timestamp strings", () => {
    const albums = buildIndex([
      track("a", "A", "2026-07-01T00:00:00.2Z"),
      track("b", "B", "2026-07-01T00:00:00.200Z"),
    ]).albums;
    expect(sortAlbumsByAdded(albums).map((row) => row.id)).toEqual(["A", "B"]);
    expect(albums.map((row) => row.addedAt)).toEqual(["2026-07-01T00:00:00.2Z", "2026-07-01T00:00:00.200Z"]);
  });
});

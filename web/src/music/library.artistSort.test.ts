import { expect, it } from "vitest";

import { artistLine, byAlbumOrder, compareText, sortTracks } from "./library";
import { track } from "./testTracks";

it("keeps artist credit, album, disc and file ordering including stable ties", () => {
  const tied = track("tie-a", { name: "Track 02.flac", artists: ["Mira"], album: "夜", discNo: 1, trackNo: 2 });
  const input = [
    track("multi", { artists: ["Mira", "陈奕迅"], artist: "ignored", album: "夜" }),
    track("multi-swapped", { artists: ["陈奕迅", "Mira"], album: "夜" }),
    track("legacy", { artist: "Mira", album: "夜", trackNo: 1 }),
    tied,
    track("tie-b", { ...tied, id: "tie-b", name: "track 2.flac" }),
    track("empty", { artists: [], artist: "Mira", album: "夜", discNo: 2, trackNo: 1 }),
    track("unknown", { artist: "", artists: [] }),
    track("missing"),
    track("blank-credit", { artists: [""] }),
    track("album", { artists: ["Mira"], album: "Alpha" }),
    tied,
  ];
  const original = [...input];
  const ascending = [...input].sort(
    (left, right) =>
      compareText(artistLine(left), artistLine(right)) ||
      compareText(left.album, right.album) ||
      byAlbumOrder(left, right),
  );
  for (const descending of [false, true]) {
    const expected = descending ? [...ascending].reverse() : ascending;
    const actual = sortTracks(input, "artist", descending);
    expect(actual).not.toBe(input);
    expect(actual).toHaveLength(expected.length);
    actual.forEach((item, i) => expect(item).toBe(expected[i]));
    input.forEach((item, i) => expect(item).toBe(original[i]));
  }
  expect(sortTracks([], "artist")).toEqual([]);
});

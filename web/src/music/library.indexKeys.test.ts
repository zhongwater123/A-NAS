import { expect, it } from "vitest";

import { buildIndex } from "./library";
import { track } from "./testTracks";

it("preserves first spellings, exact member references and raw album credits when grouping equal keys", () => {
  const first = track("one", {
    album: "混合辑",
    albumId: "album:mixed",
    trackNo: 2,
    artists: [" MiRa ", "嘉宾"],
    genres: [" MiRa ", " 中文 "],
  });
  const later = track("two", {
    album: "混合辑",
    albumId: "album:mixed",
    trackNo: 1,
    artists: ["mira", "嘉宾"],
    genres: ["mira", "中文"],
  });
  const tracks = [first, later];
  const index = buildIndex(tracks);
  const album = index.albumsById.get("album:mixed");
  expect(index.tracks).toBe(tracks);
  expect(index.byId.get("one")).toBe(first);
  expect(index.byId.get("two")).toBe(later);
  expect(album?.artist).toBe("群星");
  expect(album?.tracks[0]).toBe(later);
  expect(index.artistsByKey.get("mira")?.name).toBe(" MiRa ");
  expect(index.artistsByKey.get("嘉宾")?.albums[0]).toBe(album);
  expect(index.genresByKey.get("mira")?.name).toBe(" MiRa ");
  expect(index.genresByKey.get("中文")?.name).toBe(" 中文 ");
  expect(index.genresByKey.get("中文")?.tracks[0]).toBe(first);
  expect(buildIndex([later]).artistsByKey.get("mira")?.name).toBe("mira");
});

it("still groups credits first seen after the normalization cache fills", () => {
  const many = Array.from({ length: 4100 }, (_, i) =>
    track("artist-" + i, { artists: ["艺人" + i], genres: ["流派" + i] }),
  );
  const first = track("late-first", { artists: [" 声A "], genres: [" 后期A "] });
  const later = track("late-later", { artists: ["声a"], genres: ["后期a"] });
  const index = buildIndex([...many, first, later]);
  expect(index.artistsByKey.get("声a")?.name).toBe(" 声A ");
  expect(index.artistsByKey.get("声a")?.tracks).toEqual([first, later]);
  expect(index.genresByKey.get("后期a")?.name).toBe(" 后期A ");
  expect(index.genresByKey.get("后期a")?.tracks).toEqual([first, later]);
});

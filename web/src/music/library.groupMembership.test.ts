import { expect, it } from "vitest";

import { artistKey, artistLine, buildIndex } from "./library";
import { track } from "./testTracks";

it("adds a track once per normalized artist key without changing raw credits", () => {
  const first = track("one", {
    album: "Example",
    albumId: "album:example",
    trackNo: 1,
    artists: ["ΟΣ", "ος", "Guest"],
  });
  const second = track("two", {
    album: "Example",
    albumId: "album:example",
    trackNo: 2,
    artists: ["ος", "Guest"],
  });
  const tracks = [first, second];
  const index = buildIndex(tracks);
  const key = artistKey("ΟΣ");
  expect(artistKey("ος")).toBe(key);
  expect(index.tracks).toBe(tracks);
  expect(index.byId.get(first.id)).toBe(first);
  expect(index.artistsByKey.get(key)?.name).toBe("ΟΣ");
  expect(index.artistsByKey.get(key)?.tracks).toEqual(tracks);
  expect(index.artistsByKey.get(key)?.tracks[0]).toBe(first);
  expect(index.artistsByKey.get(key)?.tracks[1]).toBe(second);
  expect(index.artistsByKey.get("guest")?.tracks).toEqual(tracks);
  expect(index.artistsByKey.get(key)?.albums).toEqual([index.albumsById.get("album:example")]);
  expect(index.albumsById.get("album:example")?.artist).toBe("群星");
  expect(artistLine(first)).toBe("ΟΣ / ος / Guest");
});

it("adds a track once per normalized genre key while preserving covers and other genres", () => {
  const first = track("one", { genres: ["ΟΣ", "ος", "Other"], coverId: "cover-one" });
  const second = track("two", { genres: ["ος", "Other"], coverId: "cover-two" });
  const tracks = [first, second];
  const index = buildIndex(tracks);
  const genre = index.genresByKey.get(artistKey("ΟΣ"));
  expect(genre?.name).toBe("ΟΣ");
  expect(genre?.tracks).toEqual(tracks);
  expect(genre?.tracks[0]).toBe(first);
  expect(genre?.tracks[1]).toBe(second);
  expect(genre?.coverIds).toEqual(["cover-one", "cover-two"]);
  expect(index.genresByKey.get("other")?.tracks).toEqual(tracks);
  expect(first.genres).toEqual(["ΟΣ", "ος", "Other"]);
});

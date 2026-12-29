import { describe, expect, it, vi } from "vitest";

import {
  activeLine,
  buildIndex,
  canSeekLyric,
  folderKey,
  folderTracks,
  formatDuration,
  formatTotal,
  lossless,
  parseLyrics,
  qualityOf,
  search,
  sortTracks,
} from "./library";
import { moveRows } from "./MusicPanel";
import { track } from "./testTracks";
import { playlistCovers } from "./views";

const library = [
  track("a1", {
    title: "晴天",
    artist: "周杰伦",
    artists: ["周杰伦"],
    album: "叶惠美",
    albumId: "album:yhm",
    trackNo: 2,
    genres: ["流行"],
    coverId: "c1",
    durationMs: 269_000,
  }),
  track("a2", {
    title: "以父之名",
    artist: "周杰伦",
    artists: ["周杰伦"],
    album: "叶惠美",
    albumId: "album:yhm",
    trackNo: 1,
    genres: ["流行"],
    durationMs: 342_000,
  }),
  track("b1", {
    title: "Lantern Light",
    artist: "Mira Chen feat. Leo",
    artists: ["Mira Chen", "Leo"],
    album: "Midnight",
    albumId: "album:mid",
    genres: ["R&B"],
  }),
  track("b2", {
    title: "Slow Tide",
    artist: "Mira Chen",
    artists: ["Mira Chen"],
    album: "Midnight",
    albumId: "album:mid",
    discNo: 2,
  }),
  track("c1", { title: "十年", artist: "陈奕迅", artists: ["陈奕迅"] }),
];
const ids = (tracks: { id: string }[]) => tracks.map((item) => item.id);

describe("buildIndex", () => {
  // The NAS lists the songs in no particular order.
  const index = buildIndex(library.toReversed());

  it("groups albums in disc and track order with their art", () => {
    const album = index.albumsById.get("album:yhm")!;
    expect(ids(album.tracks)).toEqual(["a2", "a1"]);
    expect(album.artist).toBe("周杰伦");
    expect(album.coverId).toBe("c1");
    expect(album.durationMs).toBe(611_000);
    // Tracks without an album come last as one unknown album.
    expect(ids(index.albums)).toEqual(["album:yhm", "album:mid", "album:unknown"]);
  });

  it("credits every artist of a track and gives artists their albums", () => {
    expect(index.artists.map((artist) => artist.name)).toEqual(["陈奕迅", "周杰伦", "Leo", "Mira Chen"]);
    expect(ids(index.artistsByKey.get("leo")!.tracks)).toEqual(["b1"]);
    expect(ids(index.artistsByKey.get("mira chen")!.albums)).toEqual(["album:mid"]);
    expect(index.artistsByKey.get("周杰伦")?.coverId).toBe("c1");
    expect(index.artistsByKey.get("陈奕迅")?.albums).toEqual([]);
  });

  it("lists genres by their number of songs", () => {
    expect(index.genres.map((genre) => [genre.name, genre.tracks.length])).toEqual([
      ["流行", 2],
      ["R&B", 1],
    ]);
  });

  it("groups names that differ in case and spaces under the first spelling", () => {
    const album = { album: "混合辑", albumId: "album:mixed" };
    const mixed = buildIndex([
      track("one", { ...album, trackNo: 2, artists: [" MiRa ", "嘉宾"], genres: [" MiRa "] }),
      track("two", { ...album, trackNo: 1, artists: ["mira", "嘉宾"], genres: ["mira"] }),
    ]);
    expect(mixed.artists.map((artist) => [artist.name, artist.tracks.length])).toEqual([
      [" MiRa ", 2],
      ["嘉宾", 2],
    ]);
    expect(mixed.genres.map((genre) => [genre.name, genre.tracks.length])).toEqual([[" MiRa ", 2]]);
    expect(mixed.albums[0].artist).toBe("群星");
  });

  it("counts and queues a folder with those below it, apart from the same path in another space", () => {
    const { folders } = buildIndex([
      track("side-b", { folder: "音乐/CD2/现场", discNo: 2, trackNo: 1 }),
      track("direct-2", { folder: "音乐", trackNo: 2 }),
      track("root"),
      track("side-a", { folder: "音乐/CD2/现场", discNo: 1, trackNo: 1 }),
      track("cd10", { folder: "音乐/CD10" }),
      track("hanzi", { folder: "音乐/周杰伦" }),
      track("direct-1", { folder: "音乐", trackNo: 1 }),
      track("private", { spaceId: "space:private", folder: "音乐/CD2/现场" }),
    ]);
    const shared = folders.get(folderKey("space:shared", ""))!;
    const music = folders.get(folderKey("space:shared", "音乐"))!;
    const privateRoot = folders.get(folderKey("space:private", ""))!;

    expect([shared.total, music.total, privateRoot.total]).toEqual([7, 6, 1]);
    // Chinese collation puts Hanzi, by pinyin, before Latin names.
    expect(music.folders.map((folder) => folder.name)).toEqual(["周杰伦", "CD2", "CD10"]);
    expect(ids(folderTracks(shared))).toEqual(["root", "direct-1", "direct-2", "hanzi", "side-a", "side-b", "cd10"]);
    expect(ids(folderTracks(privateRoot))).toEqual(["private"]);
  });
});

describe("search", () => {
  const index = buildIndex(library);

  it("matches titles, artists and albums by every word, whatever the width and case", () => {
    expect(search(index, "ＭＩＲＡ").artists.map((artist) => artist.name)).toEqual(["Mira Chen"]);
    expect(ids(search(index, "mira").tracks)).toEqual(["b1", "b2"]);
    expect(ids(search(index, "叶惠美").albums)).toEqual(["album:yhm"]);
    expect(ids(search(index, "slow tide").tracks)).toEqual(["b2"]);
    expect(search(index, "slow 晴天").tracks).toEqual([]);
    expect(search(index, "   ").tracks).toEqual([]);
  });

  it("ranks an exact title, its start, the artist and the middle of a title in that order", () => {
    const ranked = buildIndex([
      track("contains", { title: "A quiet ABC" }),
      track("credit", { title: "Tide", artist: "ABC" }),
      track("prefix", { title: "Abc piano" }),
      track("exact", { title: "ＡＢＣ" }),
    ]);
    expect(ids(search(ranked, "abc").tracks)).toEqual(["exact", "prefix", "credit", "contains"]);
  });

  it("matches Hanzi by pinyin once it is loaded, also spelled in several words", () => {
    const spellings: Record<string, string[]> = { 周杰伦: ["zjl", "zhoujielun"], 晴天: ["qt", "qingtian"] };
    const pinyin = vi.fn((text: string, query: string) => spellings[text]?.includes(query) ?? false);
    expect(search(index, "zjl").tracks).toEqual([]);
    expect(search(index, "zjl", pinyin).artists.map((artist) => artist.name)).toEqual(["周杰伦"]);
    expect(ids(search(index, "zjl qt", pinyin).tracks)).toEqual(["a1"]);
    expect(ids(search(index, "zhou jie lun", pinyin).tracks)).toEqual(["a1", "a2"]);
  });
});

describe("formatting and sorting", () => {
  it.each([
    [undefined, "--:--"],
    [0, "0:00"],
    [269_400, "4:29"],
    [3_725_000, "1:02:05"],
  ])("shows a length of %s ms as %s", (ms, shown) => expect(formatDuration(ms)).toBe(shown));

  it.each([
    [27_000, "27 秒"],
    [611_000, "10 分钟"],
    [5_400_000, "1 小时 30 分钟"],
    [7_200_000, "2 小时"],
  ])("shows a total of %s ms as %s", (ms, shown) => expect(formatTotal(ms)).toBe(shown));

  it.each([
    [{ format: "flac" }, "FLAC", true],
    [{ format: "m4a" }, "AAC", false],
    [{ format: "m4a", codec: "alac" }, "ALAC", true],
    [{ format: "wma", codec: "wmalossless" }, "WMA", true],
  ] as const)("names the format of %o %s, lossless: %s", (file, name, isLossless) => {
    expect(qualityOf(track("a", file))).toBe(name);
    expect(lossless(track("a", file))).toBe(isLossless);
  });

  it("sorts by artist, then album order, and by length", () => {
    expect(ids(sortTracks(library, "artist"))).toEqual(["c1", "a2", "a1", "b2", "b1"]);
    expect(sortTracks(library, "duration", true)[0].id).toBe("a2");
  });

  it("moves playlist rows before a target", () => {
    expect(moveRows(["a", "b", "c", "d", "e"], [3], 1)).toEqual(["a", "d", "b", "c", "e"]);
    expect(moveRows(["a", "b", "c", "d", "e"], [0, 1], 4)).toEqual(["c", "d", "a", "b", "e"]);
    expect(moveRows(["a", "b", "c"], [0], 3)).toEqual(["b", "c", "a"]);
  });

  it("makes a playlist's art from its first four different covers", () => {
    const covers = { one: "c1", again: "c1", none: undefined, two: "c2", three: "c3", four: "c4", five: "c5" };
    const tracks = new Map(Object.entries(covers).map(([id, coverId]) => [id, track(id, { coverId })]));
    expect(playlistCovers(["gone", ...tracks.keys()], tracks)).toEqual(["c1", "c2", "c3", "c4"]);
  });
});

describe("lyrics", () => {
  it("parses synced LRC and finds the line playing", () => {
    const lyrics = parseLyrics("[ti:Song]\n[00:01.00]第一句\n[00:04.50]第二句\n[00:09.00]");
    expect(lyrics.synced).toBe(true);
    expect(lyrics.lines.map((line) => line.text)).toEqual(["第一句", "第二句", ""]);
    expect(activeLine(lyrics, 0.2)).toBe(-1);
    expect(activeLine(lyrics, 5)).toBe(1);
  });

  it("keeps lyrics without time tags as plain text", () => {
    const lyrics = parseLyrics("第一句\n\n第二句");
    expect(lyrics).toEqual({
      synced: false,
      lines: [
        { time: -1, text: "第一句" },
        { time: -1, text: "第二句" },
      ],
    });
    expect(activeLine(lyrics, 3)).toBe(-1);
  });

  // A positive offset brings the lyrics forward.
  it.each([
    ["-2400", 7.4],
    ["+2400", 2.6],
    ["+8000", 0],
    ["abc", 5],
    ["0", 5],
  ])("applies an offset of %s ms", (offset, time) => {
    expect(parseLyrics(`[offset:${offset}]\n[00:05.00]词`).lines[0].time).toBeCloseTo(time);
  });

  it("keeps lines an offset moved past the end of the song from being sung or sought", () => {
    const lyrics = parseLyrics("[offset:+8000]\n[00:05.00]先\n[00:07.00]后\n[00:18.00]曲尾");
    expect(activeLine(lyrics, 0, 10)).toBe(1);
    expect(activeLine(lyrics, 9.99, 10)).toBe(1);
    expect(lyrics.lines.map((line) => canSeekLyric(lyrics, line, 10))).toEqual([true, true, false]);
  });
});

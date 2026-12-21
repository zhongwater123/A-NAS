import { describe, expect, it, vi } from "vitest";

import {
  activeLine,
  buildIndex,
  folderKey,
  folderTracks,
  formatDuration,
  formatTotal,
  parseLyrics,
  relativeTime,
  search,
  sortTracks,
} from "./library";
import { moveRows } from "./MusicPanel";
import { track } from "./testTracks";

describe("music elapsed time labels", () => {
  it("does not turn elapsed days into calendar names after crossing midnight", () => {
    const now = new Date(2026, 9, 27, 0, 5).getTime();
    expect(relativeTime(new Date(2026, 9, 24, 23, 59).toISOString(), now)).toBe("2 天前");
    expect(relativeTime(new Date(2026, 9, 25, 0, 6).toISOString(), now)).toBe("1 天前");
    expect(relativeTime(new Date(2026, 9, 29, 0, 6).toISOString(), now)).toBe("2 天后");
  });
});

const library = [
  track("a1", {
    title: "晴天",
    artist: "周杰伦",
    artists: ["周杰伦"],
    album: "叶惠美",
    albumId: "album:yhm",
    trackNo: 2,
    folder: "音乐/周杰伦/叶惠美",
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
    folder: "音乐/周杰伦/叶惠美",
    genres: ["流行"],
    durationMs: 342_000,
  }),
  track("b1", {
    title: "Lantern Light",
    artist: "Mira Chen feat. Leo",
    artists: ["Mira Chen", "Leo"],
    album: "Midnight",
    albumId: "album:mid",
    folder: "音乐/Mira/Midnight/CD1",
    genres: ["R&B"],
  }),
  track("b2", {
    title: "Slow Tide",
    artist: "Mira Chen",
    artists: ["Mira Chen"],
    album: "Midnight",
    albumId: "album:mid",
    folder: "音乐/Mira/Midnight/CD2",
    discNo: 2,
  }),
  track("c1", { title: "十年", artist: "陈奕迅", artists: ["陈奕迅"], folder: "" }),
];

describe("buildIndex", () => {
  const index = buildIndex(library);

  it("groups albums in disc and track order with their art", () => {
    const album = index.albumsById.get("album:yhm")!;
    expect(album.tracks.map((item) => item.title)).toEqual(["以父之名", "晴天"]);
    expect(album.artist).toBe("周杰伦");
    expect(album.coverId).toBe("c1");
    expect(album.durationMs).toBe(611_000);
    // Tracks without an album come last as one unknown album.
    expect(index.albums.at(-1)?.id).toBe("album:unknown");
  });

  it("credits every artist of a track and gives artists their albums", () => {
    expect(index.artistsByKey.get("leo")?.tracks.map((item) => item.id)).toEqual(["b1"]);
    expect(index.artistsByKey.get("mira chen")?.albums.map((album) => album.id)).toEqual(["album:mid"]);
    expect(index.artistsByKey.get("周杰伦")?.coverId).toBe("c1");
    expect(index.artistsByKey.get("周杰伦")?.albums.map((album) => album.id)).toEqual(["album:yhm"]);
    expect(index.artistsByKey.get("陈奕迅")?.albums).toEqual([]);
  });

  it("counts tracks in folders and every folder below", () => {
    const music = index.folders.get(folderKey("space:shared", "音乐"))!;
    expect(music.total).toBe(4);
    // Chinese collation puts Hanzi, by pinyin, before Latin names.
    expect(music.folders.map((folder) => folder.name)).toEqual(["周杰伦", "Mira"]);
    expect(index.folders.get(folderKey("space:shared", ""))!.total).toBe(5);
    expect(
      folderTracks(index.folders.get(folderKey("space:shared", "音乐/Mira/Midnight"))!).map((item) => item.id),
    ).toEqual(["b1", "b2"]);
  });

  it("keeps a folder queue in order without mixing the same path in another space", () => {
    const { folders } = buildIndex([
      track("side-b", { folder: "音乐/CD2/现场", discNo: 2, trackNo: 1 }),
      track("direct-2", { folder: "音乐", trackNo: 2 }),
      track("root"),
      track("same-1", { folder: "音乐/CD2/现场", discNo: 1, trackNo: 1, name: "同名.flac" }),
      track("same-2", { folder: "音乐/CD2/现场", discNo: 1, trackNo: 1, name: "同名.flac" }),
      track("cd10", { folder: "音乐/CD10" }),
      track("direct-1", { folder: "音乐", trackNo: 1 }),
      track("private", { spaceId: "space:private", folder: "音乐/CD2/现场" }),
    ]);

    const shared = folders.get(folderKey("space:shared", ""))!;
    const music = folders.get(folderKey("space:shared", "音乐"))!;
    const show = folders.get(folderKey("space:shared", "音乐/CD2/现场"))!;
    const privateRoot = folders.get(folderKey("space:private", ""))!;

    expect([shared.total, music.total, show.total, privateRoot.total]).toEqual([7, 6, 3, 1]);
    expect(music.folders.map((folder) => folder.name)).toEqual(["CD2", "CD10"]);
    expect(folderTracks(shared).map((item) => item.id)).toEqual([
      "root",
      "direct-1",
      "direct-2",
      "same-1",
      "same-2",
      "side-b",
      "cd10",
    ]);
    expect(folderTracks(privateRoot).map((item) => item.id)).toEqual(["private"]);
    expect(folderTracks(show)).not.toBe(show.tracks);
  });

  it("collects genres", () => {
    expect(index.genres.map((genre) => [genre.name, genre.tracks.length])).toEqual([
      ["流行", 2],
      ["R&B", 1],
    ]);
  });
});

describe("search", () => {
  const index = buildIndex(library);
  const pinyin = (text: string, query: string) =>
    (({ 周杰伦: ["zjl", "zhoujielun"], 晴天: ["qt", "qingtian"] }) as Record<string, string[]>)[text]?.some((value) =>
      value.includes(query),
    ) ?? false;

  it("matches titles, artists and albums and ranks title matches first", () => {
    const results = search(index, "mira");
    expect(results.artists.map((artist) => artist.name)).toEqual(["Mira Chen"]);
    expect(results.tracks.map((item) => item.id)).toEqual(["b1", "b2"]);
    expect(search(index, "叶惠美").albums.map((album) => album.id)).toEqual(["album:yhm"]);
  });

  it("matches Hanzi by pinyin and initials once pinyin is loaded", () => {
    expect(search(index, "zjl").tracks).toEqual([]);
    expect(search(index, "zjl", pinyin).artists.map((artist) => artist.name)).toEqual(["周杰伦"]);
    expect(search(index, "qingtian", pinyin).tracks.map((item) => item.id)).toEqual(["a1"]);
  });

  it("requires every word to match", () => {
    expect(search(index, "slow tide").tracks.map((item) => item.id)).toEqual(["b2"]);
    expect(search(index, "slow 晴天").tracks).toEqual([]);
  });
});

describe("search field folds", () => {
  it("keeps weighted ranks, text normalization and the raw Han text used by pinyin after warming", () => {
    const index = buildIndex([
      track("exact", { title: "ＡＢＣ", artist: "Ｍｉｒａ", album: "Ｂｌｕｅ", albumId: "album:blue" }),
      track("prefix", { title: "Abc piano" }),
      track("contains", { title: "A quiet ABC" }),
      track("credit", { title: "Tide", artist: "ABC" }),
      track("compatibility", { title: "㊣" }),
      track("han", { title: "豈" }),
    ]);
    const matches = vi.fn((raw: string, term: string) => raw === "豈" && term === "qzx");
    for (let pass = 0; pass < 2; pass += 1) {
      matches.mockClear();
      expect(search(index, "abc", matches).tracks.map((item) => item.id)).toEqual([
        "exact",
        "prefix",
        "credit",
        "contains",
      ]);
      expect(search(index, "ＭＩＲＡ", matches).artists.map((item) => item.name)).toEqual(["Ｍｉｒａ"]);
      expect(search(index, "blue", matches).albums.map((item) => item.id)).toEqual(["album:blue"]);
      expect(search(index, "正", matches).tracks.map((item) => item.id)).toEqual(["compatibility"]);
      expect(search(index, "q z x", matches).tracks.map((item) => item.id)).toEqual(["han"]);
      expect(matches).toHaveBeenCalledWith("豈", "qzx");
      expect(matches).not.toHaveBeenCalledWith("豈", expect.any(String));
      expect(matches).not.toHaveBeenCalledWith("㊣", expect.any(String));
    }
  });

  it("does not fold library fields before searching, and starts afresh for a renamed same-ID track", () => {
    const raw = "Ｆｉｒｓｔ Ｔｉｔｌｅ";
    const candidate = track("stable", { title: raw });
    const counts = foldsSeen(raw);
    try {
      const index = buildIndex([candidate]);
      expect(search(index, "   ").tracks).toEqual([]);
      expect(counts.calls(raw)).toBe(0);
      expect(search(index, "first").tracks).toEqual([candidate]);
      expect(counts.calls(raw)).toBe(1);
      expect(search(index, "first title").tracks).toEqual([candidate]);
      expect(counts.calls(raw)).toBe(1);
      const renamed = { ...candidate, title: "Ｓｅｃｏｎｄ Ｔｉｔｌｅ" };
      const next = buildIndex([renamed]);
      expect(search(next, "first").tracks).toEqual([]);
      expect(search(next, "second").tracks).toEqual([renamed]);
      expect(search(index, "first").tracks).toEqual([candidate]);
      expect(counts.calls(raw)).toBe(1);
    } finally {
      counts.restore();
    }
  });

  it.each([
    { name: "entry count", count: 32_770, padding: "" },
    { name: "raw and folded UTF-16 units", count: 9, padding: "Ｚ".repeat(80_000) },
  ])(
    "still matches uncached fields after reaching the $name budget without evicting early entries",
    ({ count, padding }) => {
      const tracks = Array.from({ length: count }, (_, index) =>
        track(`song-${index}`, { title: `title-${index}:${padding}` }),
      );
      const index = buildIndex(tracks);
      const early = tracks[0].title;
      const late = tracks[count - 1].title;
      const counts = foldsSeen(early, late);
      try {
        expect(search(index, "nothing looking like the fixture").tracks).toEqual([]);
        expect(counts.calls(early)).toBe(1);
        expect(counts.calls(late)).toBe(1);
        expect(search(index, `ＴＩＴＬＥ-${count - 1}:`).tracks).toEqual([tracks[count - 1]]);
        expect(counts.calls(early)).toBe(1);
        expect(counts.calls(late)).toBe(2);
      } finally {
        counts.restore();
      }
    },
  );
});

function foldsSeen(...texts: (string | undefined)[]) {
  const normalize = String.prototype.normalize;
  const calls = new Map(texts.map((text) => [text, 0]));
  const spy = vi.spyOn(String.prototype, "normalize").mockImplementation(function (this: string, form?) {
    if (form === "NFKC" && calls.has(String(this))) calls.set(String(this), (calls.get(String(this)) ?? 0) + 1);
    return normalize.call(this, form);
  });
  return { calls: (text: string | undefined) => calls.get(text), restore: () => spy.mockRestore() };
}

describe("formatting and lyrics", () => {
  it("formats durations and totals", () => {
    expect(formatDuration(undefined)).toBe("--:--");
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(269_400)).toBe("4:29");
    expect(formatDuration(3_725_000)).toBe("1:02:05");
    expect(formatTotal(27_000)).toBe("27 秒");
    expect(formatTotal(611_000)).toBe("10 分钟");
    expect(formatTotal(5_400_000)).toBe("1 小时 30 分钟");
  });

  it("sorts by artist, then album order", () => {
    expect(sortTracks(library, "artist").map((item) => item.id)).toEqual(["c1", "a2", "a1", "b2", "b1"]);
    expect(sortTracks(library, "duration", true)[0].id).toBe("a2");
  });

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
});

describe("moveRows", () => {
  it("moves playlist rows before a target", () => {
    expect(moveRows(["a", "b", "c", "d", "e"], [3], 1)).toEqual(["a", "d", "b", "c", "e"]);
    expect(moveRows(["a", "b", "c", "d", "e"], [0, 1], 4)).toEqual(["c", "d", "a", "b", "e"]);
    expect(moveRows(["a", "b", "c"], [0], 3)).toEqual(["b", "c", "a"]);
  });
});

it("preserves clamped zero lyric order and excludes the end from active-line tolerance", () => {
  const lyrics = parseLyrics("[offset:-8000]\n[00:05.00]先\n[00:07.00]后\n[00:18.00]曲尾");
  expect(lyrics.lines.map((line) => [line.time, line.text])).toEqual([
    [0, "先"],
    [0, "后"],
    [10, "曲尾"],
  ]);
  expect(activeLine(lyrics, 0, 10)).toBe(1);
  expect(activeLine(lyrics, 9.99, 10)).toBe(1);
  expect(activeLine(lyrics, 10, 0)).toBe(-1);
});

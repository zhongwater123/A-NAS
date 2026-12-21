import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http as rawHttp } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession, setWriteGate } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { musicFavorites, musicHandlers, musicPlaylists, musicStatus } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { apiError, http, server } from "../test/server";
import * as api from "./api";
import { dragType } from "./context";
import { MusicPanel } from "./MusicPanel";
import styles from "./music.module.css";
import { track } from "./testTracks";

const library: api.Track[] = [
  track("file:a1", {
    title: "晴天",
    artist: "周杰伦",
    artists: ["周杰伦"],
    album: "叶惠美",
    albumId: "album:yhm",
    trackNo: 2,
    durationMs: 269_000,
  }),
  track("file:a2", {
    title: "以父之名",
    artist: "周杰伦",
    artists: ["周杰伦"],
    album: "叶惠美",
    albumId: "album:yhm",
    trackNo: 1,
    durationMs: 342_000,
  }),
  track("file:b1", {
    title: "Lantern Light",
    artist: "Mira Chen",
    artists: ["Mira Chen"],
    album: "Midnight",
    albumId: "album:mid",
    durationMs: 200_000,
  }),
];

const played: string[] = [];

beforeEach(() => {
  setSession(
    session(
      { id: "user:u1", username: "u1", role: "member" },
      { csrfToken: "csrf", expiresAt: "2026-10-11T00:00:00Z" },
    ),
  );
  window.localStorage.clear();
  played.length = 0;
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    played.push(this.src);
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// The song table is virtualized: its rows show only in a scroller of some size.
sizedScrollers();

// rowOf is the table row that shows title; a test waits for it with waitFor.
function rowOf(title: string): HTMLElement {
  const row = screen.getAllByRole("row").find((candidate) => within(candidate).queryByText(title));
  if (!row) throw new Error(`no row shows ${title}`);
  return row;
}

// The first song occupies two positions, but has just one favorite state.
async function selectPlaylist(favoriteIds: string[] = []) {
  const date = "2026-10-10T00:00:00Z";
  server.use(
    ...musicHandlers({
      tracks: library,
      favorites: favoriteIds.map((trackId) => ({ trackId, addedAt: date })),
      playlists: [
        {
          id: "playlist:1",
          name: "单曲重复",
          trackIds: ["file:a1", "file:a1", "file:b1"],
          createdAt: date,
          updatedAt: date,
        },
      ],
    }),
  );
  render(<MusicPanel userId="user:u1" />);
  fireEvent.click(await screen.findByRole("button", { name: /单曲重复/ }));
  fireEvent.keyDown(screen.getByRole("grid", { name: "歌曲" }), { key: "a", ctrlKey: true });
  return rowOf("晴天");
}

describe("MusicPanel", () => {
  it("loads the library, starts a scan and plays a song on double click", async () => {
    let scans = 0;
    server.use(...musicHandlers({ tracks: library }));
    // A use() of its own, so that this scan answers before the set's.
    server.use(
      http.post("/api/v1/music/library/scan", ({ response }) => {
        scans++;
        return response(202).json(musicStatus(library.length));
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    expect(await screen.findByText("以父之名")).toBeTruthy();
    await waitFor(() => expect(scans).toBe(1));
    expect(screen.getByText("全部歌曲 · 3 首 · 14 分钟")).toBeTruthy();

    fireEvent.doubleClick(rowOf("晴天"));
    await waitFor(() => expect(played.at(-1)).toContain("/api/v1/music/tracks/file%3Aa1/stream"));
    const console = screen.getByRole("contentinfo", { name: "播放控制" });
    expect(within(console).getByText("晴天")).toBeTruthy();
    expect(within(console).getByRole("button", { name: "播放队列" }).textContent).toBe("3");
  });

  it("keeps the song picked after one failed to play", async () => {
    server.use(...musicHandlers({ tracks: library }));
    const audio: HTMLMediaElement[] = [];
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      audio.push(this);
      return Promise.resolve();
    });
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("以父之名");
    const titles = screen
      .getAllByRole("row")
      .map((row) => library.find((item) => within(row).queryByText(item.title))?.title)
      .filter((title) => title !== undefined);
    fireEvent.doubleClick(rowOf(titles[0]));
    await waitFor(() => expect(audio).toHaveLength(1));
    const bar = within(screen.getByRole("contentinfo", { name: "播放控制" }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Left alone, the failed song gives way to the next one.
      fireEvent(audio[0], new Event("error"));
      act(() => vi.advanceTimersByTime(1200));
      expect(bar.getByText(titles[1])).toBeTruthy();
      // A song picked in the meantime stays.
      fireEvent(audio[0], new Event("error"));
      fireEvent.doubleClick(rowOf(titles[0]));
      act(() => vi.advanceTimersByTime(1200));
      expect(bar.getByText(titles[0])).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries the initial library read inside the music window", async () => {
    const user = userEvent.setup();
    let reads = 0;
    let scans = 0;
    let sourceReads = 0;
    let sourceSignal: AbortSignal | undefined;
    let reportSourceRead!: () => void;
    const sourceRead = new Promise<void>((resolve) => {
      reportSourceRead = resolve;
    });
    server.use(...musicHandlers({ tracks: library }));
    server.use(
      http.get("/api/v1/music/tracks", async ({ response }) => {
        reads++;
        if (reads === 1) {
          await sourceRead;
          return HttpResponse.error();
        }
        return response(200).json({ version: 1, items: library });
      }),
      http.get("/api/v1/music/sources", async ({ request, response }) => {
        if (++sourceReads === 1) {
          const { signal } = request;
          sourceSignal = signal;
          reportSourceRead();
          if (!signal.aborted) {
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          }
        }
        return response(200).json({ custom: false, items: [] });
      }),
      http.post("/api/v1/music/library/scan", ({ response }) => {
        scans++;
        return response(202).json(musicStatus(library.length));
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    expect(await screen.findByRole("heading", { name: "音乐库暂时打不开" })).toBeTruthy();
    expect(scans).toBe(0);
    expect(sourceSignal?.aborted).toBe(true);
    await user.click(screen.getByRole("button", { name: "重新载入" }));
    expect(await screen.findByText("以父之名")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "音乐库暂时打不开" })).toBeNull();
    await waitFor(() => expect(scans).toBe(1));
    expect(reads).toBe(2);
  });

  it("keeps indexed songs playable when starting the background scan fails", async () => {
    const user = userEvent.setup();
    let scans = 0;
    server.use(...musicHandlers({ tracks: library }));
    server.use(
      http.post("/api/v1/music/library/scan", ({ response }) => {
        scans++;
        return scans === 1 ? HttpResponse.error() : response(202).json(musicStatus(library.length));
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    expect(await screen.findByText("未能开始扫描")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "音乐库暂时打不开" })).toBeNull();
    fireEvent.doubleClick(rowOf("晴天"));
    await waitFor(() => expect(played.at(-1)).toContain("/api/v1/music/tracks/file%3Aa1/stream"));
    await user.click(screen.getByRole("button", { name: "重新扫描音乐库" }));
    expect(await screen.findByText("音乐库已是最新")).toBeTruthy();
    expect(scans).toBe(2);
    expect(rowOf("晴天")).toBeTruthy();
  });

  it.each(["playable", "empty"] as const)(
    "retries only the finished scan's catalog read while the previously loaded library is %s",
    async (before) => {
      const initial = before === "playable" ? library : [];
      const newest = track("file:synthetic-new", {
        title: "刚入库的合成曲目",
        artist: "合成歌手",
        artists: ["合成歌手"],
        album: "合成专辑",
        albumId: "album:synthetic",
      });
      const next = [...initial, newest];
      const calls = { tracks: 0, scan: 0, status: 0 };
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(...musicHandlers({ tracks: initial }));
      server.use(
        http.get("/api/v1/music/tracks", async ({ response }) => {
          ++calls.tracks;
          if (calls.tracks === 1 || calls.tracks === 3) return response(200).json({ version: 1, items: initial });
          if (calls.tracks === 2) return HttpResponse.error();
          await held;
          return response(200).json({ version: 2, items: next });
        }),
        http.post("/api/v1/music/library/scan", ({ response }) => {
          ++calls.scan;
          return response(202).json(musicStatus(initial.length, { scan: { state: "scanning", done: 0, total: 1 } }));
        }),
        http.get("/api/v1/music/library", ({ response }) => {
          ++calls.status;
          return response(200).json(musicStatus(next.length, { version: 2 }));
        }),
      );
      const user = userEvent.setup();
      render(<MusicPanel userId="user:u1" />);
      try {
        await waitFor(() => expect(calls.scan).toBe(1));
        if (before === "playable") {
          await screen.findByText("以父之名");
          fireEvent.doubleClick(rowOf("晴天"));
          await waitFor(() => expect(played.at(-1)).toContain("/api/v1/music/tracks/file%3Aa1/stream"));
        }
        const started = [...played];
        const nowPlaying = screen.getByRole("contentinfo", { name: "播放控制" });
        const status = screen.getByRole("status", { name: "音乐库状态" });
        const retry = () => within(status).findByRole("button", { name: "重试读取歌曲" });
        expect(await within(status).findByText("扫描已完成，暂未读取到最新歌曲")).toBeTruthy();
        expect(calls).toEqual({ tracks: 2, scan: 1, status: 1 });
        expect(within(status).queryByText("音乐库已是最新")).toBeNull();
        expect(screen.queryByRole("heading", { name: "还没有音乐" })).toBeNull();
        expect(screen.queryByText(newest.title)).toBeNull();
        if (before === "playable") {
          expect(screen.getByText("全部歌曲 · 3 首 · 14 分钟")).toBeTruthy();
          expect(within(nowPlaying).getByText("晴天")).toBeTruthy();
        } else {
          expect(screen.getByRole("heading", { name: "歌曲列表尚未更新" })).toBeTruthy();
        }

        await user.click(await retry());
        // A successful transport with the older version still isn't the
        // catalog the finished scan confirmed.
        await within(status).findByText("扫描已完成，暂未读取到最新歌曲");
        expect(calls).toEqual({ tracks: 3, scan: 1, status: 1 });
        await user.click(await retry());
        expect(await within(status).findByText("扫描已完成，正在读取歌曲")).toBeTruthy();
        await waitFor(() => expect(calls).toEqual({ tracks: 4, scan: 1, status: 1 }));
        expect(await retry()).toBeDisabled();

        release();
        expect(await screen.findByText(newest.title)).toBeTruthy();
        expect(within(status).getByText("音乐库已是最新")).toBeTruthy();
        expect(within(status).queryByRole("button", { name: "重试读取歌曲" })).toBeNull();
        expect(calls).toEqual({ tracks: 4, scan: 1, status: 1 });
        if (before === "playable") expect(within(nowPlaying).getByText("晴天")).toBeTruthy();
        expect(played).toEqual(started);
      } finally {
        release();
      }
    },
  );

  it("shows a useful partial scan before recovering the later final catalog read", async () => {
    const partial = track("file:partial-scan", { title: "扫描中新增的歌曲" });
    const finalTrack = track("file:finished-scan", { title: "扫描完成后的歌曲" });
    const counts = { reads: 0, scans: 0, status: 0 };
    let finishScan = false;
    let release = () => {};
    const read = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(...musicHandlers({ tracks: library }));
    server.use(
      http.get("/api/v1/music/tracks", async ({ response }) => {
        switch (++counts.reads) {
          case 1:
            return response(200).json({ version: 1, items: library });
          case 2:
            await read;
            return response(200).json({ version: 2, items: [...library, partial] });
          case 3:
            return HttpResponse.error();
          default:
            return response(200).json({ version: 4, items: [...library, partial, finalTrack] });
        }
      }),
      http.post("/api/v1/music/library/scan", ({ response }) => {
        ++counts.scans;
        return response(202).json(
          musicStatus(4, { version: 2, scan: { state: "scanning", phase: "reading", done: 1, total: 6 } }),
        );
      }),
      http.get("/api/v1/music/library", ({ response }) => {
        ++counts.status;
        return response(200).json(
          finishScan
            ? musicStatus(5, { version: 4 })
            : musicStatus(4, { version: 3, scan: { state: "scanning", phase: "reading", done: 2, total: 6 } }),
        );
      }),
    );
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    try {
      const card = within(screen.getByRole("status", { name: "音乐库状态" }));
      expect(await card.findByText("2 / 6")).toBeTruthy();
      expect(counts).toEqual({ reads: 2, scans: 1, status: 1 });
      release();
      expect(await screen.findByText(partial.title)).toBeTruthy();
      expect(card.getByText("正在读取歌曲信息")).toBeTruthy();
      finishScan = true;

      await user.click(await card.findByRole("button", { name: "重试读取歌曲" }));
      expect(await screen.findByText(finalTrack.title)).toBeTruthy();
      expect(rowOf(partial.title)).toBeTruthy();
      expect(counts).toEqual({ reads: 4, scans: 1, status: 2 });
    } finally {
      release();
    }
  });

  it("does not show endless scanning when the library is empty and the scan never started", async () => {
    server.use(...musicHandlers({ tracks: [] }));
    server.use(http.post("/api/v1/music/library/scan", () => HttpResponse.error()));
    render(<MusicPanel userId="user:u1" />);
    expect(await screen.findByRole("button", { name: "重新扫描" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "正在整理你的音乐" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "音乐库暂时打不开" })).toBeNull();
  });

  it("says the lyrics are loading until they arrive", async () => {
    let deliver: () => void = () => undefined;
    const lyrics = new Promise<void>((resolve) => {
      deliver = resolve;
    });
    server.use(
      ...musicHandlers({ tracks: [track("file:l1", { title: "有歌词的歌", lyrics: true, durationMs: 200_000 })] }),
      http.get("/api/v1/music/tracks/{trackId}/lyrics", async ({ response }) => {
        await lyrics;
        return response(200).json({ text: "[00:01.00]第一句\n[00:05.00]第二句" });
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("有歌词的歌");
    fireEvent.doubleClick(rowOf("有歌词的歌"));
    fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
    const stage = await screen.findByRole("region", { name: "正在播放" });
    expect(within(stage).getByText("正在载入歌词…")).toBeTruthy();
    expect(within(stage).queryByText("暂无歌词")).toBeNull();
    deliver();
    const first = await within(stage).findByRole("button", { name: "第一句" });
    const second = within(stage).getByRole("button", { name: "第二句" });
    first.closest("p")!.parentElement!.scrollTo = vi.fn();
    fireEvent.click(second);
    expect(second.closest("p")).toHaveClass(styles.active);
    fireEvent.click(first);
    expect(first.closest("p")).toHaveClass(styles.active);
    expect(second.closest("p")).not.toHaveClass(styles.active);
  });

  it("restarts a decoded track's stream from where the listener seeks", async () => {
    server.use(
      ...musicHandlers({
        tracks: [
          ...library,
          track("file:ape", { title: "无损的歌", format: "ape", transcode: true, durationMs: 300_000 }),
        ],
      }),
    );
    // A playing element: seeking keeps it playing from the new start.
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("无损的歌");
    expect(within(rowOf("无损的歌")).getByText("APE")).toBeTruthy();
    fireEvent.doubleClick(rowOf("无损的歌"));
    await waitFor(() => expect(played.at(-1)).toMatch(/file%3Aape\/stream$/));
    const progress = screen.getByRole("slider", { name: "播放进度" });
    expect(progress.getAttribute("aria-valuemax")).toBe("300");
    fireEvent.keyDown(progress, { key: "PageUp" });
    await waitFor(() => expect(played.at(-1)).toMatch(/file%3Aape\/stream\?start=20\.000$/));
    expect(progress.getAttribute("aria-valuenow")).toBe("20");
  });

  it("clears only upcoming entries from a shuffled queue and preserves the current song and original order", async () => {
    const [a, b, c] = library;
    const d = track("file:queue-extra", { title: "待播的合成歌曲" });
    const key = "a-nas.music.user:u1.player";
    const queue = [b.id, a.id, b.id, c.id, d.id, a.id];
    const original = [a.id, b.id, c.id, a.id, b.id, d.id];
    localStorage.setItem(key, JSON.stringify({ queue, original, index: 2, shuffle: true, repeat: "one", position: 0 }));
    server.use(...musicHandlers({ tracks: [...library, d] }));
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    const player = screen.getByRole("contentinfo", { name: "播放控制" });
    expect(await within(player).findByText(b.title)).toBeTruthy();
    await user.click(within(player).getByRole("button", { name: "播放队列" }));
    const panel = await screen.findByRole("complementary", { name: "播放队列" });
    expect(within(panel).getByRole("button", { name: `播放 ${d.title}` })).toBeTruthy();
    const starts = [...played];

    await user.click(within(panel).getByRole("button", { name: "清空接下来" }));
    expect(within(panel).queryByText("接下来播放")).toBeNull();
    expect(within(panel).queryByRole("button", { name: "清空接下来" })).toBeNull();
    expect(within(player).getByText(b.title)).toBeTruthy();
    const expectedOriginal = [a.id, b.id, b.id];
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      queue: [b.id, a.id, b.id],
      original: expectedOriginal,
      index: 2,
      repeat: "one",
      shuffle: true,
    });

    await user.click(within(player).getByRole("button", { name: "随机播放" }));
    expect(within(player).getByText(b.title)).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      queue: expectedOriginal,
      index: 2,
      repeat: "one",
      shuffle: false,
    });
    expect(played).toEqual(starts);
  });

  it("clears an unshuffled queue with no current song without starting audio or creating an original order", async () => {
    const key = "a-nas.music.user:u1.player";
    localStorage.setItem(
      key,
      JSON.stringify({ queue: library.map(({ id }) => id), index: -1, shuffle: false, repeat: "off", position: 0 }),
    );
    server.use(...musicHandlers({ tracks: library }));
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText(library[0].title);
    const player = screen.getByRole("contentinfo", { name: "播放控制" });
    await user.click(within(player).getByRole("button", { name: "播放队列" }));
    const panel = await screen.findByRole("complementary", { name: "播放队列" });
    await user.click(within(panel).getByRole("button", { name: "清空接下来" }));
    expect(within(panel).getByText("队列是空的")).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: "清空接下来" })).toBeNull();
    const state = JSON.parse(localStorage.getItem(key)!);
    expect(state).toMatchObject({ queue: [], index: -1, shuffle: false, repeat: "off" });
    expect(state.original).toBeUndefined();
    expect(played).toEqual([]);
  });

  it("keeps the source dialog open until its pending save settles", async () => {
    let release = () => {};
    const saving = new Promise<void>((resolve) => {
      release = resolve;
    });
    let scans = 0;
    let reads = 0;
    server.use(...musicHandlers({ tracks: library }));
    server.use(
      http.post("/api/v1/music/library/scan", ({ response }) =>
        ++scans === 1 ? response(202).json(musicStatus(3)) : HttpResponse.error(),
      ),
      http.get("/api/v1/music/tracks", ({ response }) => {
        if (++reads === 1) return response(200).json({ version: 1, items: library });
        if (reads === 2) return HttpResponse.error();
        return response(200).json({ version: 2, items: [track("file:new", { title: "新目录的歌曲" })] });
      }),
      http.put("/api/v1/music/sources", async ({ response }) => {
        await saving;
        return response(200).json({ custom: false, items: [] });
      }),
    );
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("晴天");
    await user.click(screen.getByRole("button", { name: "音乐文件夹" }));
    const dialog = within(screen.getByRole("dialog", { name: "音乐文件夹" }));
    try {
      await user.click(dialog.getByRole("button", { name: "保存并重新整理" }));
      expect(dialog.getByRole("button", { name: "关闭" })).toBeDisabled();
      expect(dialog.getByRole("button", { name: "取消" })).toBeDisabled();
    } finally {
      release();
    }
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "音乐文件夹" })).toBeNull());
    expect(await screen.findByText("已保存音乐文件夹，暂未读取到新列表")).toBeTruthy();
    expect(screen.queryByText("晴天")).toBeNull();
    await user.click(screen.getByRole("button", { name: "重试读取歌曲" }));
    expect(await screen.findByText("新目录的歌曲")).toBeTruthy();
    expect(scans).toBe(2);
    expect(reads).toBe(3);
  });

  it("cancels an outstanding scan status read when minimized and resumes on restore", async () => {
    let pending: AbortSignal | undefined;
    let reads = 0;
    server.use(...musicHandlers({ tracks: library }));
    server.use(
      http.post("/api/v1/music/library/scan", ({ response }) =>
        response(202).json(musicStatus(3, { scan: { state: "scanning", done: 0, total: 1 } })),
      ),
      http.get("/api/v1/music/library", async ({ request, response }) => {
        if (++reads === 1) {
          pending = request.signal;
          await new Promise<void>((resolve) =>
            request.signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        return response(200).json(musicStatus(3));
      }),
    );
    const { container } = render(
      <div data-window-id="music">
        <MusicPanel userId="user:u1" />
      </div>,
    );
    const frame = container.querySelector<HTMLElement>("[data-window-id]")!;
    await waitFor(() => expect(pending).toBeDefined(), { timeout: 4000 });
    frame.hidden = true;
    await waitFor(() => expect(pending?.aborted).toBe(true));
    frame.hidden = false;
    expect(await screen.findByText("音乐库已是最新", {}, { timeout: 4000 })).toBeTruthy();
    expect(reads).toBe(2);
  });

  it("keeps favorites and shows them under 我的收藏", async () => {
    const favorites = musicFavorites();
    server.use(...musicHandlers({ tracks: library }), ...favorites.handlers);
    render(<MusicPanel userId="user:u1" />);
    fireEvent.click(within(await waitFor(() => rowOf("晴天"))).getByRole("button", { name: "收藏" }));
    await waitFor(() => expect(favorites.sent).toEqual([{ trackId: "file:a1", favorite: true }]));
    fireEvent.click(screen.getByRole("button", { name: /我的收藏/ }));
    expect(await screen.findByRole("heading", { name: "我的收藏" })).toBeTruthy();
    expect(rowOf("晴天")).toBeTruthy();
    expect(screen.queryByText("以父之名")).toBeNull();
  });

  it("keeps the latest same-song favorite intent after the older write and after reload", async () => {
    const [first, second] = library;
    const user = userEvent.setup();
    const saved = new Set<string>();
    const writes: Array<[string, boolean]> = [];
    const completed: Array<[string, boolean]> = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(...musicHandlers({ tracks: library }));
    server.use(
      http.get("/api/v1/music/favorites", ({ response }) =>
        response(200).json({
          items: [...saved].reverse().map((trackId) => ({ trackId, addedAt: "2026-12-20T00:00:00Z" })),
        }),
      ),
      http.put("/api/v1/music/favorites/{trackId}", async ({ params, response }) => {
        const { trackId } = params;
        writes.push([trackId, true]);
        if (trackId === first.id) await held;
        saved.add(trackId);
        completed.push([trackId, true]);
        return response(204).empty();
      }),
      http.delete("/api/v1/music/favorites/{trackId}", ({ params, response }) => {
        const { trackId } = params;
        writes.push([trackId, false]);
        saved.delete(trackId);
        completed.push([trackId, false]);
        return response(204).empty();
      }),
    );
    const panel = render(<MusicPanel userId="user:u1" />);
    const toggle = (title: string, name: string) => within(rowOf(title)).getByRole("button", { name });
    try {
      await screen.findByText(first.title);
      await user.click(toggle(first.title, "收藏"));
      await waitFor(() => expect(writes).toContainEqual([first.id, true]));
      await user.click(toggle(first.title, "取消收藏"));
      await user.click(toggle(second.title, "收藏"));
      await waitFor(() => expect(completed).toContainEqual([second.id, true]));
      expect(writes.filter(([id]) => id === first.id)).toEqual([[first.id, true]]);
      expect(toggle(first.title, "收藏")).toBeTruthy();
    } finally {
      release();
    }
    await waitFor(() => expect(completed.filter(([id]) => id === first.id)).toHaveLength(2));
    expect(toggle(first.title, "收藏")).toBeTruthy();
    panel.unmount();

    render(<MusicPanel userId="user:u1" />);
    await screen.findByText(first.title);
    expect.soft(completed.filter(([id]) => id === first.id)).toEqual([
      [first.id, true],
      [first.id, false],
    ]);
    expect.soft([...saved]).toEqual([second.id]);
    expect.soft(within(rowOf(first.title)).queryByRole("button", { name: "收藏" })).toBeTruthy();
    expect(within(rowOf(second.title)).getByRole("button", { name: "取消收藏" })).toBeTruthy();
  });

  it.each([
    {
      before: ["file:a2", "file:offline"],
      changed: ["file:a1", "file:b1"],
      on: true,
      titles: ["Lantern Light", "晴天", "以父之名"],
    },
    { before: ["file:b1"], changed: ["file:a1"], on: true, titles: ["晴天", "Lantern Light"] },
    { before: ["file:a1", "file:b1", "file:a2"], changed: ["file:a1", "file:b1"], on: false, titles: ["以父之名"] },
  ])(
    "applies the menu's favorite target once per track, starting with $before",
    async ({ before, changed, on, titles }) => {
      const favorites = musicFavorites();
      server.use(...favorites.handlers);
      const row = await selectPlaylist(before);
      fireEvent.contextMenu(row);
      fireEvent.click(screen.getByRole("menuitem", { name: on ? "收藏这 3 首" : "取消收藏" }));
      await waitFor(() => expect(favorites.sent).toEqual(changed.map((trackId) => ({ trackId, favorite: on }))));
      expect(within(screen.getByRole("grid")).getAllByRole("button", { name: on ? "取消收藏" : "收藏" })).toHaveLength(
        3,
      );
      fireEvent.click(screen.getByRole("button", { name: /我的收藏/ }));
      const rows = screen.getAllByRole("row").slice(1);
      expect(rows).toHaveLength(titles.length);
      titles.forEach((title, i) => expect(within(rows[i]).getByText(title)).toBeTruthy());
    },
  );

  it("drops the full selection on 我的收藏 without toggling repeats or existing favorites off", async () => {
    const favorites = musicFavorites();
    server.use(...favorites.handlers);
    const row = await selectPlaylist(["file:b1"]);
    const data = new Map<string, string>();
    const dataTransfer = {
      get types() {
        return Array.from(data.keys());
      },
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? "",
      setDragImage: vi.fn(),
    };
    fireEvent.dragStart(row, { dataTransfer });
    expect(JSON.parse(dataTransfer.getData(dragType)).ids).toEqual(["file:a1", "file:a1", "file:b1"]);
    const target = screen.getByRole("button", { name: /我的收藏/ });
    expect(fireEvent.dragOver(target, { dataTransfer })).toBe(false);
    fireEvent.drop(target, { dataTransfer });
    await waitFor(() => expect(favorites.sent).toEqual([{ trackId: "file:a1", favorite: true }]));
    expect(within(screen.getByRole("grid")).getAllByRole("button", { name: "取消收藏" })).toHaveLength(3);
  });

  it("rolls back only the rejected favorite in a playlist selection", async () => {
    server.use(
      http.put("/api/v1/music/favorites/{trackId}", ({ params, response }) =>
        params.trackId === "file:a1" ? response(404).json(apiError("not_found")) : response(204).empty(),
      ),
    );
    const row = await selectPlaylist();
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "收藏这 3 首" }));
    expect(await screen.findByText("内容已不存在")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "收藏" })).toBeTruthy();
    expect(within(rowOf("Lantern Light")).getByRole("button", { name: "取消收藏" })).toBeTruthy();
  });

  it.each([
    { scenario: "keeps the final favorite", refused: false, readd: true },
    { scenario: "does not replay a refused favorite", refused: true, readd: true },
    { scenario: "keeps the confirmed off state after refusal", refused: true, readd: false },
  ])("$scenario when clicks change while the first favorite is pending", async ({ refused, readd }) => {
    const held = deferred();
    const started = deferred();
    const sent: boolean[] = [];
    server.use(...musicHandlers({ tracks: library }));
    server.use(
      http.delete("/api/v1/music/favorites/{trackId}", ({ response }) => {
        sent.push(false);
        return response(204).empty();
      }),
      http.put("/api/v1/music/favorites/{trackId}", async ({ response }) => {
        sent.push(true);
        started.resolve();
        await held.promise;
        return refused ? response(404).json(apiError("not_found")) : response(204).empty();
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("晴天");
    const song = within(rowOf("晴天"));
    fireEvent.click(song.getByRole("button", { name: "收藏" }));
    try {
      await started.promise;
      fireEvent.click(song.getByRole("button", { name: "取消收藏" }));
      if (readd) fireEvent.click(song.getByRole("button", { name: "收藏" }));
      expect(sent).toEqual([true]);
      expect(screen.getByText("正在保存 1 首歌曲的收藏修改。")).toBeTruthy();
    } finally {
      held.resolve();
    }
    await waitFor(() => expect(screen.queryByText(/正在保存.*收藏修改/)).toBeNull());
    expect(song.getByRole("button", { name: refused ? "收藏" : "取消收藏" })).toBeEnabled();
    expect(screen.queryAllByText("内容已不存在")).toHaveLength(refused && readd ? 1 : 0);
    expect(sent).toEqual([true]);
  });

  it("orders favorite after a held unfavorite of the same track", async () => {
    const [first] = library;
    const held = deferred();
    const started = deferred();
    const sent: boolean[] = [];
    let saved = true;
    server.use(
      ...musicHandlers({ tracks: library, favorites: [{ trackId: first.id, addedAt: "2026-12-20T00:00:00Z" }] }),
    );
    server.use(
      http.delete("/api/v1/music/favorites/{trackId}", async ({ response }) => {
        sent.push(false);
        started.resolve();
        await held.promise;
        saved = false;
        return response(204).empty();
      }),
      http.put("/api/v1/music/favorites/{trackId}", ({ response }) => {
        sent.push(true);
        saved = true;
        return response(204).empty();
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    const song = within(await waitFor(() => rowOf(first.title)));
    fireEvent.click(song.getByRole("button", { name: "取消收藏" }));
    try {
      await started.promise;
      fireEvent.click(song.getByRole("button", { name: "收藏" }));
      expect(sent).toEqual([false]);
    } finally {
      held.resolve();
    }
    await waitFor(() => expect(sent).toEqual([false, true]));
    expect(saved).toBe(true);
    expect(song.getByRole("button", { name: "取消收藏" })).toBeTruthy();
  });

  it.each(["lost response", "unexpected success"] as const)(
    "does not drain a queued favorite after %s, including after a valid status read",
    async (kind) => {
      const [first, second] = library;
      const user = userEvent.setup();
      const held = deferred();
      const started = deferred();
      const sent: Array<[string, boolean]> = [];
      let reads = 0;
      server.use(...musicHandlers({ tracks: library }));
      server.use(
        rawHttp.put(new URL("/api/v1/music/favorites/:trackId", window.location.origin).href, async ({ params }) => {
          const id = String(params.trackId);
          sent.push([id, true]);
          if (id !== first.id) return new HttpResponse(null, { status: 204 });
          started.resolve();
          await held.promise;
          return kind === "lost response" ? HttpResponse.error() : HttpResponse.json({}, { status: 200 });
        }),
        http.delete("/api/v1/music/favorites/{trackId}", ({ params, response }) => {
          sent.push([params.trackId, false]);
          return response(204).empty();
        }),
        rawHttp.get(new URL("/api/v1/music/favorites", window.location.origin).href, () => {
          switch (++reads) {
            case 1:
              return HttpResponse.json({ items: [] });
            case 2:
              return HttpResponse.json({ items: [{ trackId: first.id }] });
            default:
              // Intentionally omit B: this read may publish only the locked A.
              return HttpResponse.json({ items: [{ trackId: first.id, addedAt: "2026-12-20T00:00:00Z" }] });
          }
        }),
      );
      render(<MusicPanel userId="user:u1" />);
      const song = within(await waitFor(() => rowOf(first.title)));
      const other = within(rowOf(second.title));
      await user.click(song.getByRole("button", { name: "收藏" }));
      try {
        await started.promise;
        await user.click(song.getByRole("button", { name: "取消收藏" }));
        await user.click(other.getByRole("button", { name: "收藏" }));
        await waitFor(() =>
          expect(sent).toEqual([
            [first.id, true],
            [second.id, true],
          ]),
        );
      } finally {
        held.resolve();
      }
      await screen.findByText("收藏修改未确认，未发送后续修改");
      expect(song.getByRole("button", { name: "收藏" })).toBeDisabled();
      expect(reads).toBe(1);

      await user.click(screen.getByRole("button", { name: "查看收藏状态" }));
      await screen.findByText("暂未读到收藏状态，未确认的歌曲在本窗口仍不能修改。");
      expect(song.getByRole("button", { name: "收藏" })).toBeDisabled();
      await user.click(screen.getByRole("button", { name: "查看收藏状态" }));
      await screen.findByText("已读取当前收藏状态，未确认的歌曲在本窗口仍不能修改。");
      expect(song.getByRole("button", { name: "取消收藏" })).toBeDisabled();
      expect(other.getByRole("button", { name: "取消收藏" })).toBeEnabled();
      fireEvent.contextMenu(rowOf(first.title));
      fireEvent.click(screen.getByRole("menuitem", { name: "取消收藏" }));
      expect(sent).toEqual([
        [first.id, true],
        [second.id, true],
      ]);
      expect(reads).toBe(3);
    },
  );

  it.each(["transport", "write gate"] as const)(
    "retires a queued favorite when the window closes during the %s",
    async (kind) => {
      const [first] = library;
      const held = deferred();
      const started = deferred();
      const sent: boolean[] = [];
      const write = vi.spyOn(api, "setFavorite");
      const unbind =
        kind === "write gate"
          ? setWriteGate(async () => {
              started.resolve();
              await held.promise;
              return true;
            })
          : () => {};
      server.use(...musicHandlers({ tracks: library }));
      server.use(
        http.put("/api/v1/music/favorites/{trackId}", async ({ response }) => {
          sent.push(true);
          if (kind === "transport") {
            started.resolve();
            await held.promise;
          }
          return response(204).empty();
        }),
        http.delete("/api/v1/music/favorites/{trackId}", ({ response }) => {
          sent.push(false);
          return response(204).empty();
        }),
      );
      const panel = render(<MusicPanel userId="user:u1" />);
      try {
        const song = within(await waitFor(() => rowOf(first.title)));
        fireEvent.click(song.getByRole("button", { name: "收藏" }));
        await started.promise;
        fireEvent.click(song.getByRole("button", { name: "取消收藏" }));
        panel.unmount();
        expect(write.mock.calls[0][2]?.aborted).toBe(true);
        await act(async () => {
          held.resolve();
          // JSDOM may normalize the transport rejection across realms.
          await expect(write.mock.results[0].value).rejects.toBeDefined();
        });
        expect(write.mock.calls.map(([, on]) => on)).toEqual([true]);
        expect(sent).toEqual(kind === "transport" ? [true] : []);
      } finally {
        held.resolve();
        unbind();
      }
    },
  );

  it("leaves Enter on a song's own button to that button, with songs selected", async () => {
    const user = userEvent.setup();
    const favorites = musicFavorites();
    server.use(...musicHandlers({ tracks: library }), ...favorites.handlers);
    render(<MusicPanel userId="user:u1" />);
    const row = await waitFor(() => rowOf("晴天"));
    fireEvent.click(row);
    within(row).getByRole("button", { name: "收藏" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(favorites.sent).toEqual([{ trackId: "file:a1", favorite: true }]));
    expect(played).toEqual([]);
  });

  it("creates a playlist from a song's context menu", async () => {
    const user = userEvent.setup();
    const playlists = musicPlaylists();
    server.use(...musicHandlers({ tracks: library }), playlists.handler);
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("Lantern Light");
    fireEvent.contextMenu(rowOf("Lantern Light"));
    await user.click(screen.getByRole("menuitem", { name: "添加到歌单" }));
    // Moving from the menu to its submenu must not close the submenu.
    await user.click(screen.getByRole("menuitem", { name: "新建歌单…" }));
    await user.type(screen.getByRole("textbox", { name: "歌单名称" }), "夜跑");
    await user.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(playlists.created).toEqual([{ name: "夜跑", trackIds: ["file:b1"] }]));
    expect(await screen.findByRole("button", { name: /夜跑/ })).toBeTruthy();
  });

  it("explains how to add music when the library is empty", async () => {
    server.use(...musicHandlers({ tracks: [] }));
    const openFiles = vi.fn();
    render(<MusicPanel userId="user:u1" onOpenFiles={openFiles} />);
    expect(await screen.findByRole("heading", { name: "还没有音乐" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开文件管理" }));
    expect(openFiles).toHaveBeenCalled();
  });
});

it("does not report that playback skipped a sole failed song", async () => {
  const [song] = library;
  server.use(...musicHandlers({ tracks: [song] }));
  const audio: HTMLMediaElement[] = [];
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    audio.push(this);
    return Promise.resolve();
  });
  render(<MusicPanel userId="user:u1" />);
  await screen.findByText(song.title);
  fireEvent.doubleClick(rowOf(song.title));
  await waitFor(() => expect(audio).toHaveLength(1));
  fireEvent(audio[0], new Event("error"));
  expect(await screen.findByText(`无法播放“${song.title}”`, { exact: false })).toHaveTextContent(
    `无法播放“${song.title}”`,
  );
  expect(screen.queryByText(/已跳过/)).not.toBeInTheDocument();
  expect(within(screen.getByRole("contentinfo", { name: "播放控制" })).getByText(song.title)).toBeInTheDocument();
});

it("explains a browser-blocked play when no media error comes and permits explicit retry", async () => {
  const [song] = library;
  server.use(...musicHandlers({ tracks: [song] }));
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockRejectedValueOnce(new DOMException("play refused", "NotAllowedError"))
    .mockResolvedValue(undefined);
  render(<MusicPanel userId="user:u1" />);
  await screen.findByText(song.title);
  fireEvent.doubleClick(rowOf(song.title));
  expect(await screen.findByText("浏览器阻止了播放，请再次点按播放")).toBeInTheDocument();
  const controls = within(screen.getByRole("contentinfo", { name: "播放控制" }));
  expect(controls.getByText(song.title)).toBeInTheDocument();
  expect(play).toHaveBeenCalledTimes(1);
  fireEvent.click(controls.getByRole("button", { name: "播放" }));
  await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
});

it("ignores a late browser refusal after choosing another song", async () => {
  let rejectOld: (error: unknown) => void = () => {};
  const old = new Promise<void>((_resolve, reject) => {
    rejectOld = reject;
  });
  server.use(...musicHandlers({ tracks: library }));
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockReturnValueOnce(old).mockResolvedValue(undefined);
  render(<MusicPanel userId="user:u1" />);
  await screen.findByText(library[0].title);
  fireEvent.doubleClick(rowOf(library[0].title));
  await waitFor(() => expect(play).toHaveBeenCalledTimes(1));
  fireEvent.doubleClick(rowOf(library[1].title));
  await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
  await act(async () => rejectOld(new DOMException("late refusal", "NotAllowedError")));
  expect(screen.queryByText("浏览器阻止了播放，请再次点按播放")).not.toBeInTheDocument();
  expect(within(screen.getByRole("contentinfo", { name: "播放控制" })).getByText(library[1].title)).toBeInTheDocument();
});

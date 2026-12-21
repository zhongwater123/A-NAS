import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicFavorites, musicHandlers, musicPlaylists, musicStatus } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
import * as api from "./api";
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

  it.each(["专辑", "歌手"])("does not rebuild %s covers when changing the volume", async (tab) => {
    const cover = vi.spyOn(api, "coverURL");
    server.use(...musicHandlers({ tracks: library.map((item) => ({ ...item, coverId: item.albumId })) }));
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("音乐库已是最新");

    // Count the grid's render work, not downloads or elapsed time.
    cover.mockClear();
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${tab}`) }));
    expect(cover).toHaveBeenCalledWith("album:yhm", "large");
    cover.mockClear();
    const volume = screen.getByRole("slider", { name: "音量" });
    volume.focus();
    fireEvent.keyDown(volume, { key: "ArrowDown" });
    expect(volume).toHaveAttribute("aria-valuenow", "75");
    expect(volume).toHaveFocus();
    expect(cover).not.toHaveBeenCalled();
  });

  it("moves the album highlight when the next song comes from another card's menu", async () => {
    server.use(...musicHandlers({ tracks: library }));
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("晴天");
    fireEvent.click(screen.getByRole("button", { name: /^专辑/ }));
    const first = screen.getByRole("button", { name: "播放专辑 叶惠美" });
    const second = screen.getByRole("button", { name: "播放专辑 Midnight" });
    fireEvent.click(first);
    expect(played.at(-1)).toContain("file%3Aa2/stream");
    expect(first.closest("article")).toHaveClass(styles.playing);
    expect(second.closest("article")).not.toHaveClass(styles.playing);

    fireEvent.contextMenu(second);
    fireEvent.click(screen.getByRole("menuitem", { name: "下一首播放" }));
    fireEvent.click(screen.getByRole("button", { name: "下一首" }));
    expect(played.at(-1)).toContain("file%3Ab1/stream");
    expect(first.closest("article")).not.toHaveClass(styles.playing);
    expect(second.closest("article")).toHaveClass(styles.playing);
  });

  it.each([
    ["专辑", "播放专辑 叶惠美", "打开专辑 叶惠美"],
    ["歌手", "播放 周杰伦 的歌曲", "打开歌手 周杰伦"],
  ])("uses the rescanned tracks even when a %s card keeps its key", async (tab, play, open) => {
    server.use(...musicHandlers({ tracks: library }));
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("音乐库已是最新");
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${tab}`) }));
    expect(screen.getByRole("button", { name: play })).toBeTruthy();

    const replacement = { ...library[0], id: "file:new", title: "新歌曲" };
    server.use(
      http.post("/api/v1/music/library/scan", ({ response }) => response(202).json(musicStatus(1, { version: 2 }))),
      http.get("/api/v1/music/tracks", ({ response }) => response(200).json({ version: 2, items: [replacement] })),
    );
    fireEvent.click(screen.getByRole("button", { name: "重新扫描音乐库" }));
    await screen.findByText("1 首歌曲");
    fireEvent.click(screen.getByRole("button", { name: play }));
    expect(played.at(-1)).toContain("file%3Anew/stream");
    fireEvent.click(screen.getByRole("button", { name: open }));
    await waitFor(() => expect(rowOf("新歌曲")).toBeTruthy());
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

it.each([
  [24, 4],
  [2_000, 200],
])("keeps genre artwork stable under player controls (%s tracks / %s genres)", async (count, genres) => {
  const tracks = Array.from({ length: count }, (_, i) =>
    track(`genre-perf:${i}`, {
      title: `Genre probe track ${i}`,
      genres: [`Genre Group ${i % genres}`],
      coverId: `genre-cover:${i % genres}`,
    }),
  );
  server.use(...musicHandlers({ tracks }));
  const art = vi.spyOn(api, "coverURL");
  try {
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("音乐库已是最新");
    art.mockClear();
    const openGenres = screen.getByRole("button", { name: /^类型/ });
    fireEvent.click(openGenres);
    const last = screen.getByRole("button", { name: new RegExp(`^Genre Group ${genres - 1} `) });
    const img = last.querySelector("img");
    expect(img?.getAttribute("src")).toContain(`genre-cover%3A${genres - 1}`);
    const coldCalls = art.mock.calls.length;
    const mute = screen.getByRole("button", { name: "静音" });
    mute.focus();
    art.mockClear();
    for (let i = 0; i < 8; i++) {
      fireEvent.click(mute);
    }
    const hotCalls = art.mock.calls.length;
    expect(mute).toHaveFocus();
    expect(last.querySelector("img")).toBe(img);
    expect(coldCalls).toBe(genres);
    expect(hotCalls).toBe(0);
    fireEvent.contextMenu(last);
    expect(screen.getByRole("menuitem", { name: "下一首播放" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(last);
    expect(screen.getByRole("heading", { name: `Genre Group ${genres - 1}` })).toBeInTheDocument();
  } finally {
    art.mockRestore();
  }
});

it("keeps genre actions current when a scan replaces its cover and tracks", async () => {
  const initial = track("file:genre-old", { title: "旧类型曲目", genres: ["融合"], coverId: "old-art" });
  const replacement = track("file:genre-new", { title: "新类型曲目", genres: ["融合"], coverId: "new-art" });
  let lists = 0;
  let scans = 0;
  server.use(...musicHandlers({ tracks: [initial] }));
  server.use(
    http.post("/api/v1/music/library/scan", ({ response }) => response(202).json(musicStatus(1, { version: ++scans }))),
    http.get("/api/v1/music/tracks", ({ response }) =>
      response(200).json(++lists === 1 ? { version: 1, items: [initial] } : { version: 2, items: [replacement] }),
    ),
  );
  render(<MusicPanel userId="user:u1" />);
  await screen.findByText("音乐库已是最新");
  fireEvent.click(screen.getByRole("button", { name: /^类型/ }));
  const before = screen.getByRole("button", { name: /^融合/ });
  expect(before.querySelector("img")?.getAttribute("src")).toContain("old-art");
  fireEvent.click(screen.getByRole("button", { name: "静音" }));
  expect(lists).toBe(1);
  expect(scans).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "重新扫描音乐库" }));
  await waitFor(() => expect(before.querySelector("img")?.getAttribute("src")).toContain("new-art"));
  expect(screen.getByRole("button", { name: /^融合/ })).toBe(before);
  expect(lists).toBe(2);
  expect(scans).toBe(2);
  fireEvent.contextMenu(before);
  fireEvent.click(screen.getByRole("menuitem", { name: "播放" }));
  expect(played.at(-1)).toContain("file%3Agenre-new/stream");
  fireEvent.click(before);
  expect(screen.getByRole("heading", { name: "融合" })).toBeInTheDocument();
  expect(rowOf(replacement.title)).toBeInTheDocument();
});

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http as rawHttp } from "msw";
import { describe, expect, it } from "vitest";

import { deferred } from "../test/deferred";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { library, rowOf, setupMusicPanel } from "./testMusicPanel";
import { track } from "./testTracks";

const { played } = setupMusicPanel();

describe("MusicPanel", () => {
  it("retries the initial library read inside the music window", async () => {
    const user = userEvent.setup();
    let reads = 0;
    let scans = 0;
    let sourceReads = 0;
    let sourceSignal: AbortSignal | undefined;
    const { promise: sourceRead, resolve: reportSourceRead } = deferred();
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

  it("shows saved songs again after an explicit catalog scan without rewriting the collections", async () => {
    const returned = library[1];
    const initial = library.filter((song) => song.id !== returned.id);
    const stamp = "2026-10-10T00:00:00Z";
    let scans = 0;
    let trackReads = 0;
    const musicWrites: string[] = [];
    const record = ({ request }: { request: Request }) => {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/v1/music/") && request.method !== "GET") {
        musicWrites.push(`${request.method} ${path}`);
      }
    };
    server.use(
      ...musicHandlers({
        tracks: initial,
        favorites: [
          { trackId: initial[0].id, addedAt: stamp },
          { trackId: returned.id, addedAt: stamp },
        ],
        recent: [
          { trackId: initial[0].id, playedAt: stamp, plays: 1 },
          { trackId: returned.id, playedAt: stamp, plays: 1 },
        ],
        playlists: [
          {
            id: "playlist:checked",
            name: "验收歌单",
            trackIds: [returned.id],
            createdAt: stamp,
            updatedAt: stamp,
          },
        ],
      }),
    );
    server.use(
      http.post("/api/v1/music/library/scan", ({ response }) =>
        response(202).json(++scans === 1 ? musicStatus(initial.length) : musicStatus(library.length, { version: 2 })),
      ),
      http.get("/api/v1/music/tracks", ({ response }) => {
        trackReads++;
        return response(200).json(scans < 2 ? { version: 1, items: initial } : { version: 2, items: library });
      }),
    );
    server.events.on("request:start", record);
    try {
      const user = userEvent.setup();
      render(<MusicPanel userId="user:u1" />);
      await user.click(await screen.findByRole("button", { name: /^验收歌单/ }));
      expect(await screen.findByText("歌单中的歌曲暂不可用")).toBeTruthy();
      for (const name of ["我的收藏", "最近播放"]) {
        await user.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));
        expect(await screen.findByText(/1 首暂不可用/)).toBeTruthy();
        expect(rowOf(initial[0].title)).toBeTruthy();
        expect(screen.getByRole("button", { name: "播放全部" })).toBeEnabled();
      }
      await user.click(screen.getByRole("button", { name: "重新扫描音乐库" }));
      await waitFor(() => expect(rowOf(returned.title)).toBeTruthy());
      expect(screen.queryByText(/首暂不可用/)).toBeNull();
      await user.click(screen.getByRole("button", { name: /^我的收藏/ }));
      await waitFor(() => expect(rowOf(returned.title)).toBeTruthy());
      expect(screen.queryByText(/首暂不可用/)).toBeNull();
      await user.click(screen.getByRole("button", { name: /^验收歌单/ }));
      await waitFor(() => expect(rowOf(returned.title)).toBeTruthy());
      expect(screen.queryByText("歌单中的歌曲暂不可用")).toBeNull();
      expect(trackReads).toBe(2);
      expect(musicWrites).toEqual(["POST /api/v1/music/library/scan", "POST /api/v1/music/library/scan"]);
      expect(played).toEqual([]);
    } finally {
      server.events.removeListener("request:start", record);
    }
  });

  it("keeps indexed songs playable and admits only one scan while its response is held", async () => {
    const user = userEvent.setup();
    let scanPosts = 0;
    const { promise: held, resolve: release } = deferred();
    server.use(...musicHandlers({ tracks: library }));
    server.use(
      http.post("/api/v1/music/library/scan", async ({ response }) => {
        if (++scanPosts === 1) await held;
        return response(202).json(musicStatus(library.length));
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    const card = within(screen.getByRole("status", { name: "音乐库状态" }));
    const scanButton = () => card.getByRole("button", { name: "重新扫描音乐库" });
    try {
      await screen.findByText("晴天");
      await waitFor(() => expect(scanPosts).toBe(1));
      // Click before letting the first receipt through. The old window sent
      // both clicks as extra POSTs even though the songs were already usable.
      await user.click(scanButton());
      await user.click(scanButton());
      expect(scanPosts).toBe(1);
      expect(scanButton()).toBeDisabled();
      expect(card.getByText("正在请求扫描")).toBeTruthy();
      fireEvent.doubleClick(rowOf("晴天"));
      await waitFor(() => expect(played.at(-1)).toContain("/api/v1/music/tracks/file%3Aa1/stream"));
      release();
      await card.findByText("音乐库已是最新");
      await user.click(scanButton());
      await waitFor(() => expect(scanPosts).toBe(2));
      await card.findByText("音乐库已是最新");
    } finally {
      release();
    }
  });

  it.each(["network", "unavailable", "incomplete body", "unexpected status"] as const)(
    "checks an unconfirmed %s scan receipt by GET before allowing an explicit new scan",
    async (kind) => {
      const user = userEvent.setup();
      const calls = { scan: 0, status: 0 };
      const { promise: held, resolve: release } = deferred();
      server.use(...musicHandlers({ tracks: library }));
      // These fixtures intentionally violate the contract, which the typed
      // handlers used for ordinary responses would reject at compile time.
      server.use(
        rawHttp.post(new URL("/api/v1/music/library/scan", window.location.origin).href, () => {
          if (++calls.scan > 1) return HttpResponse.json(musicStatus(library.length), { status: 202 });
          switch (kind) {
            case "network":
              return HttpResponse.error();
            case "unavailable":
              return HttpResponse.json({ error: { code: "request_failed", message: "暂不可用" } }, { status: 503 });
            case "incomplete body":
              return HttpResponse.json({ version: 1, tracks: library.length }, { status: 202 });
            case "unexpected status":
              return HttpResponse.json(musicStatus(library.length), { status: 200 });
          }
        }),
        rawHttp.get(new URL("/api/v1/music/library", window.location.origin).href, async () => {
          // A malformed GET leaves the original outcome unknown, too.
          if (++calls.status === 1) return HttpResponse.json({ version: 1 }, { status: 200 });
          await held;
          return HttpResponse.json(musicStatus(library.length));
        }),
      );
      render(<MusicPanel userId="user:u1" />);
      const card = within(screen.getByRole("status", { name: "音乐库状态" }));
      const checkButton = () => card.getByRole("button", { name: "查看扫描状态" });
      try {
        await card.findByText("未收到扫描确认");
        expect(calls).toEqual({ scan: 1, status: 0 });
        expect(rowOf("晴天")).toBeTruthy();
        expect(card.queryByRole("button", { name: "重新扫描音乐库" })).toBeNull();
        await user.click(checkButton());
        await card.findByText("暂未读到扫描状态");
        await user.click(checkButton());
        await card.findByText("正在读取扫描状态");
        await waitFor(() => expect(calls).toEqual({ scan: 1, status: 2 }));
        await user.click(checkButton());
        expect(checkButton()).toBeDisabled();
        expect(calls).toEqual({ scan: 1, status: 2 });

        release();
        await card.findByText("当前未在扫描");
        expect(card.queryByText("音乐库已是最新")).toBeNull();
        expect(calls).toEqual({ scan: 1, status: 2 });
        await user.click(card.getByRole("button", { name: "重新扫描音乐库" }));
        await card.findByText("音乐库已是最新");
        expect(calls).toEqual({ scan: 2, status: 2 });
      } finally {
        release();
      }
    },
  );

  it("admits the saved sources' scan while the old receipt is held and ignores the older reply", async () => {
    const user = userEvent.setup();
    let scans = 0;
    let saves = 0;
    let reads = 0;
    let releaseFirst = () => {};
    let releaseSecond = () => {};
    let firstReplied = () => {};
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const firstReply = new Promise<void>((resolve) => {
      firstReplied = resolve;
    });
    const newTrack = track("file:new-source", { title: "新来源的歌曲" });
    server.use(...musicHandlers({ tracks: library }));
    server.use(
      http.post("/api/v1/music/library/scan", async ({ response }) => {
        if (++scans === 1) {
          await first;
          firstReplied();
          return response(202).json(musicStatus(99, { scan: { state: "scanning", done: 42, total: 99 } }));
        }
        await second;
        return response(202).json(musicStatus(1, { version: 2 }));
      }),
      http.put("/api/v1/music/sources", ({ response }) => {
        saves++;
        return response(200).json({ custom: false, items: [] });
      }),
      http.get("/api/v1/music/tracks", ({ response }) => {
        const initial = ++reads === 1;
        return response(200).json({ version: initial ? 1 : 2, items: initial ? library : [newTrack] });
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    const card = within(screen.getByRole("status", { name: "音乐库状态" }));
    try {
      await screen.findByText("晴天");
      await waitFor(() => expect(scans).toBe(1));
      await user.click(card.getByRole("button", { name: "音乐文件夹" }));
      const dialog = within(screen.getByRole("dialog", { name: "音乐文件夹" }));
      await user.click(dialog.getByRole("button", { name: "保存并重新整理" }));
      await waitFor(() => expect(scans).toBe(2));
      expect(saves).toBe(1);

      await act(async () => {
        releaseFirst();
        await firstReply;
      });
      expect(card.getByText("正在请求扫描")).toBeTruthy();
      expect(card.queryByText("42 / 99")).toBeNull();
      expect(card.getByRole("button", { name: "重新扫描音乐库" })).toBeDisabled();
      releaseSecond();
      await card.findByText("音乐库已是最新");
      expect(await screen.findByText(newTrack.title)).toBeTruthy();
      expect(screen.queryByText("晴天")).toBeNull();
      expect(scans).toBe(2);
    } finally {
      releaseFirst();
      releaseSecond();
    }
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
      const { promise: held, resolve: release } = deferred();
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
    const { promise: read, resolve: release } = deferred();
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

  it("does not show endless scanning or offer a second POST when the empty library's receipt is unknown", async () => {
    server.use(...musicHandlers({ tracks: [] }));
    server.use(http.post("/api/v1/music/library/scan", () => HttpResponse.error()));
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    expect(await screen.findByRole("heading", { name: "尚未确认扫描请求" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重新扫描" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "正在整理你的音乐" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "音乐库暂时打不开" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "查看扫描状态" }));
    expect(await screen.findByRole("button", { name: "重新扫描" })).toBeTruthy();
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
});

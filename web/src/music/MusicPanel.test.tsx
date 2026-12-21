import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { onSessionEnded, setSession, setWriteGate } from "../api/client";
import { deferred } from "../test/deferred";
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
  it.each([1, 2])(
    "checks source settings after an unknown save without replaying or scanning (catalog version %i)",
    async (nextVersion) => {
      const previous = {
        custom: true,
        items: [{ spaceId: "space:shared", spaceKind: "shared" as const, folderId: "dir:old", path: "旧目录" }],
      };
      const current = { custom: false, items: [{ spaceId: "space:shared", spaceKind: "shared" as const, path: "" }] };
      let observed: typeof previous | typeof current = previous;
      let sourceReads = 0;
      let currentCatalogReads = 0;
      let scans = 0;
      const writes: unknown[] = [];
      server.use(...musicHandlers({ tracks: library, sources: previous }));
      server.use(
        http.get("/api/v1/music/sources", ({ response }) => {
          sourceReads++;
          if (sourceReads === 2) {
            return response.untyped(
              HttpResponse.json(
                { error: { code: "volume_unavailable", message: "volume is unavailable" } },
                { status: 503 },
              ),
            );
          }
          if (sourceReads === 3) {
            return response.untyped(HttpResponse.json({ custom: "invalid", items: [] }));
          }
          return response(200).json(observed);
        }),
        http.get("/api/v1/music/tracks", ({ response }) => {
          if (observed.custom) return response(200).json({ version: 1, items: library });
          if (++currentCatalogReads === 1) return response(200).json({ version: 0, items: library });
          return response(200).json({
            version: nextVersion,
            items: [track("file:new", { title: "当前目录的歌曲" })],
          });
        }),
        http.post("/api/v1/music/library/scan", ({ response }) => {
          scans++;
          return response(202).json(musicStatus(library.length));
        }),
        http.put("/api/v1/music/sources", async ({ request, response }) => {
          writes.push(await request.json());
          observed = current;
          // Common server error after the modeled commit, not a declared successful receipt.
          return response.untyped(
            HttpResponse.json(
              { error: { code: "internal_error", message: "request could not be completed" } },
              { status: 500 },
            ),
          );
        }),
      );
      const user = userEvent.setup();
      render(<MusicPanel userId="user:u1" />);
      await screen.findByText("晴天");
      await waitFor(() => expect(scans).toBe(1));
      await user.click(screen.getByRole("button", { name: "音乐文件夹" }));
      const dialog = within(screen.getByRole("dialog", { name: "音乐文件夹" }));
      const save = dialog.getByRole("button", { name: "保存并重新整理" });
      await user.click(dialog.getByRole("radio", { name: /个人空间和共享空间/ }));
      await user.click(save);
      await waitFor(() => expect(writes).toEqual([{ custom: false, items: [] }]));
      const check = await dialog.findByRole("button", { name: "读取当前设置" });
      expect(save).toBeDisabled();
      expect(sourceReads).toBe(1);

      await user.click(check);
      expect(await dialog.findByText("暂未读取到当前设置，可以再读取一次。")).toBeTruthy();
      expect(save).toBeDisabled();
      await user.click(check);
      await waitFor(() => expect(sourceReads).toBe(3));
      expect(await dialog.findByText("暂未读取到当前设置，可以再读取一次。")).toBeTruthy();
      expect(save).toBeDisabled();
      await user.click(check);
      expect(await dialog.findByText("当前设置与草稿一致。无法确认上一次保存结果。")).toBeTruthy();
      expect(save).toBeDisabled();
      expect(dialog.getByRole("radio", { name: /个人空间和共享空间/ })).toBeChecked();
      await user.click(dialog.getByRole("button", { name: "关闭" }));
      expect(await screen.findByText("暂未读取到当前设置的歌曲")).toBeTruthy();
      expect(screen.queryByText("晴天")).toBeNull();
      await user.click(screen.getByRole("button", { name: "重试读取歌曲" }));
      expect(await screen.findByText("当前目录的歌曲")).toBeTruthy();
      expect(screen.queryByText("晴天")).toBeNull();
      expect(sourceReads).toBe(4);
      expect(currentCatalogReads).toBe(2);
      expect(writes).toHaveLength(1);
      expect(scans).toBe(1);
    },
  );

  it.each(["old read completes last", "old read advances while checking", "same folder ID changes path"] as const)(
    "guards the catalog when %s",
    async (race) => {
      const advances = race === "old read advances while checking";
      const renames = race === "same folder ID changes path";
      const oldSources = {
        custom: true,
        items: [{ spaceId: "space:shared", spaceKind: "shared" as const, folderId: "dir:old", path: "旧目录" }],
      };
      const newSources = renames
        ? { ...oldSources, items: [{ ...oldSources.items[0], path: "改名目录" }] }
        : {
            custom: false,
            items: [{ spaceId: "space:shared", spaceKind: "shared" as const, path: "" }],
          };
      const stale = track("file:stale", { title: "延迟的旧目录" });
      const fresh = track("file:fresh", { title: "核对后的新目录" });
      const rejected = track("file:rejected", { title: "低版本列表" });
      const oldRead = deferred();
      const oldReturned = deferred();
      const settings = deferred();
      let oldSignal: AbortSignal | undefined;
      const calls = { tracks: 0, sources: 0, writes: 0, scans: 0 };
      server.use(...musicHandlers({ tracks: library, sources: oldSources }));
      server.use(
        http.get("/api/v1/music/tracks", async ({ request, response }) => {
          switch (++calls.tracks) {
            case 1:
              return response(200).json({ version: 1, items: library });
            case 2:
              oldSignal = request.signal;
              await oldRead.promise;
              oldReturned.resolve();
              return response(200).json({ version: advances ? 2 : 1, items: [stale] });
            case 3:
              return response(200).json({ version: 1, items: [advances ? rejected : fresh] });
            default:
              return response(200).json({ version: 2, items: [fresh] });
          }
        }),
        http.post("/api/v1/music/library/scan", ({ response }) => {
          calls.scans++;
          return response(202).json(
            musicStatus(library.length, {
              version: 2,
              scan: { state: "scanning", phase: "reading", done: 1, total: 2 },
            }),
          );
        }),
        http.get("/api/v1/music/sources", async ({ response }) => {
          if (++calls.sources === 1) return response(200).json(oldSources);
          await settings.promise;
          return response(200).json(newSources);
        }),
        http.put("/api/v1/music/sources", ({ response }) => {
          calls.writes++;
          return response.untyped(
            HttpResponse.json({ error: { code: "internal_error", message: "receipt failed" } }, { status: 500 }),
          );
        }),
      );
      const user = userEvent.setup();
      render(<MusicPanel userId="user:u1" />);
      try {
        await screen.findByText("晴天");
        await waitFor(() => expect(calls.tracks).toBe(2));
        await user.click(screen.getByRole("button", { name: "音乐文件夹" }));
        const dialog = within(screen.getByRole("dialog", { name: "音乐文件夹" }));
        if (!renames) await user.click(dialog.getByRole("radio", { name: /个人空间和共享空间/ }));
        await user.click(dialog.getByRole("button", { name: "保存并重新整理" }));
        expect(calls.writes).toBe(1);
        await user.click(await dialog.findByRole("button", { name: "读取当前设置" }));
        await waitFor(() => expect(calls.sources).toBe(2));
        expect(oldSignal?.aborted).toBe(false);
        if (advances) {
          oldRead.resolve();
          expect(await screen.findByText(stale.title)).toBeTruthy();
        }
        settings.resolve();
        await dialog.findByText(/当前设置与草稿一致/);
        await user.click(dialog.getByRole("button", { name: "关闭" }));
        if (advances) {
          expect(await screen.findByText("暂未读取到当前设置的歌曲")).toBeTruthy();
          expect(screen.queryByText(rejected.title)).toBeNull();
          expect(screen.queryByText(stale.title)).toBeNull();
          expect(calls.tracks).toBe(3);
          await user.click(screen.getByRole("button", { name: "重试读取歌曲" }));
        }
        expect(await screen.findByText(fresh.title)).toBeTruthy();
        if (!advances) {
          expect(oldSignal?.aborted).toBe(true);
          await act(async () => {
            oldRead.resolve();
            await oldReturned.promise;
          });
        }
        expect(screen.queryByText(stale.title)).toBeNull();
        expect(screen.getByText(fresh.title)).toBeTruthy();
        expect(calls).toEqual({ tracks: advances ? 4 : 3, sources: 2, writes: 1, scans: 1 });
      } finally {
        oldRead.resolve();
        settings.resolve();
      }
    },
  );

  it.each([false, true])("preserves source ownership after an uncertain save (remount %s)", async (remount) => {
    const previous = {
      custom: true,
      items: [{ spaceId: "space:shared", spaceKind: "shared" as const, folderId: "dir:old", path: "只读旧目录" }],
    };
    const readStarted = deferred<AbortSignal>();
    const releaseRead = deferred<void>();
    const readSettled = deferred<void>();
    let sourceReads = 0;
    let scans = 0;
    const writes: unknown[] = [];
    server.use(...musicHandlers({ tracks: library, sources: previous }));
    server.use(
      http.get("/api/v1/music/sources", async ({ request, response }) => {
        const read = ++sourceReads;
        if (read === 2 && remount) {
          readStarted.resolve(request.signal);
          await releaseRead.promise;
          readSettled.resolve();
          return response(200).json({ custom: false, items: [] });
        }
        return response(200).json(previous);
      }),
      http.post("/api/v1/music/library/scan", ({ response }) => {
        scans++;
        return response(202).json(musicStatus(library.length));
      }),
      http.put("/api/v1/music/sources", async ({ request, response }) => {
        writes.push(await request.json());
        return response.untyped(
          HttpResponse.json(
            { error: { code: "internal_error", message: "request could not be completed" } },
            { status: 500 },
          ),
        );
      }),
    );
    const user = userEvent.setup();
    const first = render(<MusicPanel userId="user:u1" />);
    await screen.findByText("晴天");
    await waitFor(() => expect(scans).toBe(1));
    const open = async () => {
      await user.click(screen.getByRole("button", { name: "音乐文件夹" }));
      return within(screen.getByRole("dialog", { name: "音乐文件夹" }));
    };
    const dialog = await open();
    const draft = dialog.getByRole("radio", { name: /个人空间和共享空间/ });
    const save = dialog.getByRole("button", { name: "保存并重新整理" });
    await user.click(draft);
    await user.click(save);
    await user.click(await dialog.findByRole("button", { name: "读取当前设置" }));
    if (remount) {
      try {
        const signal = await readStarted.promise;
        first.unmount();
        render(<MusicPanel userId="user:u1" />);
        await screen.findByText("晴天");
        await waitFor(() => expect(scans).toBe(2));
        expect(signal.aborted).toBe(true);
        await act(async () => {
          releaseRead.resolve();
          await readSettled.promise;
        });
        const newDialog = await open();
        expect(newDialog.getByRole("radio", { name: /只整理指定的文件夹/ })).toBeChecked();
        expect(newDialog.getByText("只读旧目录", { selector: "strong" })).toBeTruthy();
        expect(newDialog.queryByRole("button", { name: "读取当前设置" })).toBeNull();
      } finally {
        releaseRead.resolve();
      }
    } else {
      expect(await dialog.findByText("当前设置与草稿不同。无法确认上一次保存结果。")).toBeTruthy();
      expect(draft).toBeChecked();
      expect(save).toBeDisabled();
      await user.click(dialog.getByRole("button", { name: "关闭" }));
      expect(screen.getByText("晴天")).toBeTruthy();
    }
    expect(writes).toEqual([{ custom: false, items: [] }]);
    expect(scans).toBe(remount ? 2 : 1);
    expect(sourceReads).toBe(remount ? 3 : 2);
  });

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

  it("opens and plays tracks before playlists settle and retries only the failed collection", async () => {
    const held = deferred();
    const favorites = musicFavorites();
    const writes = musicPlaylists();
    const counts = { tracks: 0, playlists: 0, favorites: 0, scans: 0 };
    server.use(...musicHandlers({ tracks: library }), ...favorites.handlers, writes.handler);
    server.use(
      http.get("/api/v1/music/tracks", ({ response }) => {
        counts.tracks++;
        return response(200).json({ version: 1, items: library });
      }),
      http.post("/api/v1/music/library/scan", ({ response }) => {
        counts.scans++;
        return response(202).json(musicStatus(3));
      }),
      http.get("/api/v1/music/favorites", ({ response }) =>
        ++counts.favorites === 1
          ? HttpResponse.error()
          : response(200).json({ items: [{ trackId: "file:a1", addedAt: "2026-10-01T00:00:00Z" }] }),
      ),
      http.get("/api/v1/music/playlists", async ({ response }) => {
        if (++counts.playlists === 1) {
          await held.promise;
          return HttpResponse.error();
        }
        return response(200).json({
          items: [
            {
              id: "playlist:fixture",
              name: "示例歌单",
              trackIds: ["file:a1"],
              createdAt: "2026-10-01T00:00:00Z",
              updatedAt: "2026-10-01T00:00:00Z",
            },
          ],
        });
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    try {
      const song = await waitFor(() => rowOf("晴天"));
      expect(screen.getByText("正在读取歌单…")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /^新建/ })).toBeNull();
      expect(within(song).queryByRole("button", { name: "收藏" })).toBeNull();
      fireEvent.doubleClick(song);
      expect(played.at(-1)).toContain("file%3Aa1/stream");
      const bar = within(screen.getByRole("contentinfo", { name: "播放控制" }));
      expect(bar.queryByRole("button", { name: "收藏" })).toBeNull();
      fireEvent.contextMenu(song);
      expect(screen.queryByRole("menuitem", { name: "收藏" })).toBeNull();
      fireEvent.click(screen.getByRole("menuitem", { name: "添加到歌单" }));
      expect(screen.queryByRole("menuitem", { name: "新建歌单…" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "我的收藏" }));
      expect(await screen.findByText("暂时无法读取收藏")).toBeTruthy();
      expect(screen.queryByText("还没有收藏")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "重试读取收藏" }));
      expect(await within(await waitFor(() => rowOf("晴天"))).findByRole("button", { name: "取消收藏" })).toBeTruthy();
      expect(counts).toEqual({ tracks: 1, playlists: 1, favorites: 2, scans: 1 });
      expect(favorites.sent).toEqual([]);

      held.resolve();
      expect(await screen.findByText("暂时无法读取歌单")).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "音乐库暂时打不开" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "重试读取歌单" }));
      expect(await screen.findByRole("button", { name: /示例歌单/ })).toBeTruthy();
      expect(counts).toEqual({ tracks: 1, playlists: 2, favorites: 2, scans: 1 });
      expect(writes.created).toEqual([]);
      expect(bar.getByText("晴天")).toBeTruthy();
    } finally {
      held.resolve();
    }
  });

  it("keeps the catalog read alive while music folders are read and never edits unknown folders", async () => {
    const held = deferred();
    const catalog = deferred();
    const calls = { sources: 0, tracks: 0, scans: 0 };
    let catalogSignal: AbortSignal | undefined;
    server.use(...musicHandlers({ tracks: library }));
    server.use(
      http.get("/api/v1/music/sources", async ({ response }) => {
        if (++calls.sources === 1) {
          await held.promise;
          return HttpResponse.error();
        }
        return response(200).json({
          custom: true,
          items: [{ spaceId: "space:shared", spaceKind: "shared", path: "专用音乐", folderId: "file:music" }],
        });
      }),
      http.get("/api/v1/music/tracks", async ({ request, response }) => {
        if (++calls.tracks === 1) return response(200).json({ version: 1, items: library });
        catalogSignal = request.signal;
        await catalog.promise;
        return response(200).json({ version: 2, items: library });
      }),
      http.post("/api/v1/music/library/scan", ({ response }) => {
        calls.scans++;
        return response(202).json(musicStatus(3, { version: 2 }));
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    try {
      await screen.findByText("晴天");
      await waitFor(() => expect(catalogSignal).toBeDefined());
      fireEvent.click(screen.getByRole("button", { name: "音乐文件夹" }));
      expect(screen.getByText("正在读取音乐文件夹…")).toBeTruthy();
      expect(screen.queryByRole("dialog", { name: "音乐文件夹" })).toBeNull();
      held.resolve();
      fireEvent.click(await screen.findByRole("button", { name: "重试读取音乐文件夹" }));
      await screen.findByRole("button", { name: /专用音乐/ });
      fireEvent.click(screen.getByRole("button", { name: "音乐文件夹" }));
      const chooser = within(screen.getByRole("dialog", { name: "音乐文件夹" }));
      expect(chooser.getByRole("radio", { name: /只整理指定的文件夹/ })).toBeChecked();
      expect(chooser.getByText("专用音乐")).toBeTruthy();
      expect(catalogSignal?.aborted).toBe(false);
      expect(calls).toEqual({ sources: 2, tracks: 2, scans: 1 });
      catalog.resolve();
      await screen.findByText("音乐库已是最新");
    } finally {
      held.resolve();
      catalog.resolve();
    }
  });

  it.each(["success", "lost response"])("reads fresh history after one early play with %s", async (receipt) => {
    const oldRead = deferred();
    const playReceipt = deferred();
    const posts: string[] = [];
    let reads = 0;
    let committed = false;
    let oldSignal: AbortSignal | undefined;
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    server.use(...musicHandlers({ tracks: library }));
    server.use(
      http.get("/api/v1/music/recent", async ({ request, response }) => {
        if (++reads === 1) {
          oldSignal = request.signal;
          await oldRead.promise;
          return response(200).json({ items: [{ trackId: "file:b1", plays: 2, playedAt: "2026-10-01T00:00:00Z" }] });
        }
        expect(committed).toBe(true);
        return response(200).json({ items: [{ trackId: "file:a1", plays: 1, playedAt: "2026-10-02T00:00:00Z" }] });
      }),
      http.post("/api/v1/music/plays", async ({ request, response }) => {
        posts.push((await request.json()).trackId);
        await playReceipt.promise;
        committed = true;
        return receipt === "lost response" ? HttpResponse.error() : response(204).empty();
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    try {
      fireEvent.doubleClick(await waitFor(() => rowOf("晴天")));
      const audio = play.mock.contexts.at(-1) as HTMLMediaElement;
      expect(audio).toBeDefined();
      fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
      expect(screen.getByText("正在读取播放记录…")).toBeTruthy();
      expect(screen.queryByText("还没有播放记录")).toBeNull();
      expect(screen.queryByRole("button", { name: "清空记录" })).toBeNull();

      act(() => {
        for (let second = 1; second <= 10; second++) {
          audio.currentTime = second;
          fireEvent.timeUpdate(audio);
        }
      });
      await waitFor(() => expect(posts).toEqual(["file:a1"]));
      expect(oldSignal?.aborted).toBe(true);
      oldRead.resolve();
      expect(reads).toBe(1);
      playReceipt.resolve();
      await waitFor(() => expect(rowOf("晴天")).toBeTruthy());
      expect(screen.queryByText("Lantern Light")).toBeNull();
      expect(reads).toBe(2);
      expect(posts).toEqual(["file:a1"]);
    } finally {
      oldRead.resolve();
      playReceipt.resolve();
    }
  });

  it("does not open the catalog or start its scan after an ancillary read ends the session", async () => {
    const allowed = deferred();
    const trackRead = vi.spyOn(api, "readTracks");
    const ended = vi.fn(() => setSession());
    const unsubscribe = onSessionEnded(ended);
    let scans = 0;
    server.use(...musicHandlers({ tracks: library }));
    server.use(
      http.get("/api/v1/music/tracks", async ({ response }) => {
        await allowed.promise;
        return response(200).json({ version: 1, items: library });
      }),
      http.get("/api/v1/music/playlists", () => new HttpResponse(null, { status: 401 })),
      http.post("/api/v1/music/library/scan", ({ response }) => {
        scans++;
        return response(202).json(musicStatus(3));
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    try {
      await waitFor(() => expect(ended).toHaveBeenCalledOnce());
      await act(async () => {
        allowed.resolve();
        await trackRead.mock.results[0].value;
      });
      expect(screen.queryByText("晴天")).toBeNull();
      expect(scans).toBe(0);
    } finally {
      allowed.resolve();
      unsubscribe();
    }
  });

  it.each(["history", "favorite"] as const)(
    "retires a %s write still waiting for the gate when a collection reports 401",
    async (which) => {
      const expired = deferred();
      const gateDecision = deferred<boolean>();
      const ended = vi.fn(() => setSession());
      const unsubscribe = onSessionEnded(ended);
      const write =
        which === "history"
          ? (["POST", "/api/v1/music/plays"] as const)
          : (["PUT", "/api/v1/music/favorites/file%3Aa1"] as const);
      const gated = vi.fn((method: string, path: string) =>
        method === write[0] && path === write[1] ? gateDecision.promise : Promise.resolve(true),
      );
      const releaseGate = setWriteGate(gated);
      const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
      const record = vi.spyOn(api, "recordPlay");
      const favorite = vi.spyOn(api, "setFavorite");
      const favorites = musicFavorites();
      const recent = deferred();
      const posts: string[] = [];
      server.use(...musicHandlers({ tracks: library }), ...favorites.handlers);
      server.use(
        http.get("/api/v1/music/playlists", async () => {
          await expired.promise;
          return new HttpResponse(null, { status: 401 });
        }),
        http.get("/api/v1/music/recent", async ({ response }) => {
          await recent.promise;
          return response(200).json({ items: [] });
        }),
        http.post("/api/v1/music/plays", async ({ request, response }) => {
          posts.push((await request.json()).trackId);
          return response(204).empty();
        }),
      );
      render(<MusicPanel userId="user:u1" />);
      try {
        const row = await waitFor(() => rowOf("晴天"));
        if (which === "history") {
          fireEvent.doubleClick(row);
          const audio = play.mock.contexts.at(-1) as HTMLMediaElement;
          expect(audio).toBeDefined();
          act(() => {
            for (let second = 1; second <= 10; second++) {
              audio.currentTime = second;
              fireEvent.timeUpdate(audio);
            }
          });
        } else {
          fireEvent.click(await within(row).findByRole("button", { name: "收藏" }));
        }
        await waitFor(() => expect(gated).toHaveBeenCalledWith(...write));
        const apiCall = which === "history" ? record : favorite;
        expect(apiCall).toHaveBeenCalledOnce();
        const signal = which === "history" ? record.mock.calls[0][1] : favorite.mock.calls[0][2];
        expired.resolve();
        await waitFor(() => expect(ended).toHaveBeenCalledOnce());
        await waitFor(() => expect(signal?.aborted).toBe(true));
        await act(async () => {
          gateDecision.resolve(true);
          // The abort error is normalized by the API client in some runtimes.
          await expect(apiCall.mock.results[0].value).rejects.toBeDefined();
        });
        expect(posts).toEqual([]);
        expect(favorites.sent).toEqual([]);
      } finally {
        expired.resolve();
        gateDecision.resolve(false);
        recent.resolve();
        releaseGate();
        unsubscribe();
      }
    },
  );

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
    await user.click(screen.getByRole("button", { name: "文件夹" }));
    await screen.findByRole("button", { name: /^共享空间/ });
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
    fireEvent.click(await within(await waitFor(() => rowOf("晴天"))).findByRole("button", { name: "收藏" }));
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
    (await within(row).findByRole("button", { name: "收藏" })).focus();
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
    await user.click(await screen.findByRole("menuitem", { name: "新建歌单…" }));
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

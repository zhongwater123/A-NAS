import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";

import { onSessionEnded, setSession, setWriteGate } from "../api/client";
import { deferred } from "../test/deferred";
import { musicFavorites, musicHandlers, musicPlaylists, musicStatus } from "../test/handlers/music";
import { http, server } from "../test/server";
import * as api from "./api";
import { MusicPanel } from "./MusicPanel";
import styles from "./music.module.css";
import { library, rowOf, setupMusicPanel } from "./testMusicPanel";
import { track } from "./testTracks";

const { played } = setupMusicPanel();

describe("MusicPanel", () => {
  it.each([
    { hidden: false, modifiers: { ctrlKey: true } },
    { hidden: true, modifiers: { ctrlKey: true } },
    { hidden: true, modifiers: { metaKey: true } },
  ])("opens search from the music shortcut ($hidden, $modifiers)", async ({ hidden, modifiers }) => {
    server.use(...musicHandlers({ tracks: library }));
    const { container } = render(<MusicPanel userId="user:u1" />);
    await screen.findByText("以父之名");
    const nav = screen.getByRole("navigation", { name: "音乐导航" });
    const sidebarSearch = within(nav).getByRole("searchbox");
    if (hidden) {
      sidebarSearch.closest("label")!.style.display = "none";
      const narrow = document.createElement("style");
      narrow.textContent = `.${styles.muSearchInline} { display: flex; }`;
      container.append(narrow);
      // JSDOM has no CSS container sizing. Model the real inability to focus
      // the hidden sidebar input without requiring a browser or width fixture.
      vi.spyOn(sidebarSearch, "focus").mockImplementation(() => undefined);
    }
    const start = screen.getByRole("grid", { name: "歌曲" });
    start.focus();
    expect(document.activeElement).toBe(start);
    expect(fireEvent.keyDown(start, { key: "f", ...modifiers, shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(start, { key: "f", ...modifiers })).toBe(false);
    const entry = hidden ? await within(screen.getByRole("main")).findByRole("searchbox") : sidebarSearch;
    await waitFor(() => expect(document.activeElement).toBe(entry));
    fireEvent.change(entry, { target: { value: "晴天" } });
    await screen.findByRole("heading", { name: "“晴天”" });
    expect(fireEvent.keyDown(entry, { key: "f", ...modifiers })).toBe(false);
    expect(document.activeElement).toBe(entry);
    expect(entry).toHaveValue("晴天");
  });

  it("leaves browser Find available if the narrow catalog is still loading", () => {
    server.use(...musicHandlers({ tracks: library }));
    render(<MusicPanel userId="user:u1" />);
    const nav = within(screen.getByRole("navigation", { name: "音乐导航" }));
    const openSongs = nav.getByRole("button", { name: "音乐库" });
    const sidebarSearch = nav.getByRole("searchbox");
    sidebarSearch.closest("label")!.style.display = "none";
    vi.spyOn(sidebarSearch, "focus").mockImplementation(() => undefined);
    openSongs.focus();
    expect(document.activeElement).toBe(openSongs);
    expect(fireEvent.keyDown(openSongs, { key: "f", ctrlKey: true })).toBe(true);
    expect(document.activeElement).toBe(openSongs);
    expect(within(screen.getByRole("main")).queryByRole("searchbox", { hidden: true })).toBeNull();
  });

  it("keeps a song-info dialog open when Escape belongs to another app", async () => {
    server.use(...musicHandlers({ tracks: library }));
    render(
      <>
        <MusicPanel userId="user:u1" />
        <button type="button">另一个应用</button>
      </>,
    );
    await screen.findByText("晴天");
    fireEvent.contextMenu(rowOf("晴天"));
    await userEvent.click(await screen.findByText("歌曲信息"));
    expect(screen.getByRole("dialog", { name: "歌曲信息" })).toBeVisible();

    const sibling = screen.getByRole("button", { name: "另一个应用" });
    sibling.focus();
    expect(sibling).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    const info = screen.getByRole("dialog", { name: "歌曲信息" });
    expect(info).toBeVisible();
    expect(sibling).toHaveFocus();

    within(info).getByRole("button", { name: "完成" }).focus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "歌曲信息" })).not.toBeInTheDocument();
  });

  it("hands keyboard menu focus to song info and returns it to the invoking grid", async () => {
    server.use(...musicHandlers({ tracks: library }));
    render(
      <>
        <MusicPanel userId="user:u1" />
        <button type="button">另一个应用</button>
      </>,
    );
    await screen.findByText("晴天");
    const grid = screen.getByRole("grid", { name: "歌曲" });
    grid.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    const item = await screen.findByRole("menuitem", { name: "歌曲信息" });
    item.focus();
    await userEvent.keyboard("{Enter}");
    const info = screen.getByRole("dialog", { name: "歌曲信息" });
    expect(info).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    expect(info).not.toBeInTheDocument();
    expect(grid).toHaveFocus();

    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    const reopened = await screen.findByRole("menuitem", { name: "歌曲信息" });
    reopened.focus();
    const sibling = screen.getByRole("button", { name: "另一个应用" });
    document.addEventListener("menu.itemSelect", () => sibling.focus(), { once: true });
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "歌曲信息" })).toBeVisible();
    expect(sibling).toHaveFocus();
  });

  it("hands focus to song info again after another selection while it is open", async () => {
    server.use(...musicHandlers({ tracks: library }));
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("晴天");
    const openInfo = async (title: string) => {
      fireEvent.contextMenu(rowOf(title));
      await userEvent.click(await screen.findByRole("menuitem", { name: "歌曲信息" }));
      const info = screen.getByRole("dialog", { name: "歌曲信息" });
      expect(within(info).getByText(title)).toBeVisible();
      expect(info).toHaveFocus();
    };
    await openInfo("晴天");
    await openInfo("以父之名");
    await openInfo("以父之名");
  });

  it.each(["normal", "retry", "minimized"])("refreshes a relocated custom source (%s)", async (kind) => {
    const fails = kind === "retry";
    const source = { spaceId: "space:shared", spaceKind: "shared" as const, folderId: "folder:music", path: "Old" };
    const song = track("file:relocated", { title: "原来的曲目", folder: "Old" });
    let sources = 0;
    let scans = 0;
    let tracks = 0;
    let writes = 0;
    let statusReads = 0;
    const { promise: ready, resolve: release } = deferred();
    server.use(...musicHandlers({ tracks: [song] }));
    server.use(
      http.get("/api/v1/music/sources", ({ response }) => {
        ++sources;
        if (fails && sources === 2) return new HttpResponse(null, { status: 503 });
        return response(200).json({ custom: true, items: [{ ...source, path: sources === 1 ? "Old" : "Renamed" }] });
      }),
      http.put("/api/v1/music/sources", () => {
        writes++;
        return HttpResponse.error();
      }),
      http.get("/api/v1/music/library", ({ response }) => {
        statusReads++;
        return response(200).json(musicStatus(1, { version: 2 }));
      }),
      http.get("/api/v1/music/tracks", ({ response }) =>
        response(200).json({
          version: ++tracks === 1 ? 1 : 2,
          items: [tracks === 1 ? song : { ...song, folder: "Renamed" }],
        }),
      ),
      http.post("/api/v1/music/library/scan", async ({ response }) => {
        scans++;
        await ready;
        return response(202).json(musicStatus(1, { version: 2 }));
      }),
    );
    const { container } = render(
      <div data-window-id="music">
        <MusicPanel userId="user:u1" />
      </div>,
    );
    const frame = container.querySelector<HTMLElement>("[data-window-id]")!;

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "文件夹" }));
    try {
      await user.click(await screen.findByRole("button", { name: /Old.*1 首/ }));
      expect(await screen.findByRole("heading", { name: "Old" })).toBeTruthy();
      if (kind === "minimized")
        await act(async () => {
          frame.hidden = true;
        });
    } finally {
      release();
    }
    if (kind === "minimized") {
      await screen.findByText("扫描已完成，正在读取歌曲");
      expect(sources).toBe(1);
      expect(tracks).toBe(1);
      await act(async () => {
        frame.hidden = false;
      });
    }
    if (fails) {
      const retry = await screen.findByRole("button", { name: "重试读取音乐来源" });
      expect(sources).toBe(2);
      await user.click(retry);
    }
    expect(await screen.findByRole("heading", { name: "Renamed" })).toBeTruthy();
    expect(await screen.findByText("原来的曲目")).toBeTruthy();
    expect(sources).toBe(fails ? 3 : 2);
    expect(scans).toBe(1);
    expect(writes).toBe(0);
    expect(tracks).toBe(2);
    expect(statusReads).toBe(0);
  });

  it.each(["normal", "retry"])("keeps a nested folder within the relocated custom source (%s)", async (kind) => {
    const fails = kind === "retry";
    const source = { spaceId: "space:shared", spaceKind: "shared" as const, folderId: "folder:music", path: "Old" };
    const song = track("file:relocated", { title: "原来的曲目", folder: "Old/Child/Grandchild" });
    let sources = 0;
    let scans = 0;
    let tracks = 0;
    let writes = 0;
    let statusReads = 0;
    const { promise: ready, resolve: release } = deferred();
    server.use(...musicHandlers({ tracks: [song] }));
    server.use(
      http.get("/api/v1/music/sources", ({ response }) => {
        ++sources;
        if (fails && sources === 2) return new HttpResponse(null, { status: 503 });
        return response(200).json({ custom: true, items: [{ ...source, path: sources === 1 ? "Old" : "Renamed" }] });
      }),
      http.put("/api/v1/music/sources", () => {
        writes++;
        return HttpResponse.error();
      }),
      http.get("/api/v1/music/library", ({ response }) => {
        statusReads++;
        return response(200).json(musicStatus(1, { version: 2 }));
      }),
      http.get("/api/v1/music/tracks", ({ response }) =>
        response(200).json({
          version: ++tracks === 1 ? 1 : 2,
          items: [tracks === 1 ? song : { ...song, folder: "Renamed/Child/Grandchild" }],
        }),
      ),
      http.post("/api/v1/music/library/scan", async ({ response }) => {
        scans++;
        await ready;
        return response(202).json(musicStatus(1, { version: 2 }));
      }),
    );
    render(<MusicPanel userId="user:u1" />);

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "文件夹" }));
    try {
      await user.click(await screen.findByRole("button", { name: /Old.*1 首/ }));
      expect(await screen.findByRole("heading", { name: "Old" })).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Child 1 首" }));
      await user.click(screen.getByRole("button", { name: "Grandchild 1 首" }));
      expect(await screen.findByText("原来的曲目")).toBeVisible();
    } finally {
      release();
    }
    if (fails) {
      const retry = await screen.findByRole("button", { name: "重试读取音乐来源" });
      expect(sources).toBe(2);
      await user.click(retry);
    }
    expect(await screen.findByRole("button", { name: "Renamed" })).toBeVisible();
    expect(
      within(screen.getByRole("navigation", { name: "文件夹路径" })).getByRole("button", { name: "Renamed" }),
    ).toBeVisible();
    expect(await screen.findByRole("heading", { name: "Grandchild" })).toBeTruthy();
    expect(await screen.findByText("原来的曲目")).toBeTruthy();
    expect(sources).toBe(fails ? 3 : 2);
    expect(scans).toBe(1);
    expect(writes).toBe(0);
    expect(tracks).toBe(2);
    expect(statusReads).toBe(0);
    await user.click(
      within(screen.getByRole("navigation", { name: "文件夹路径" })).getByRole("button", { name: "Child" }),
    );
    expect(await screen.findByRole("heading", { name: "Child" })).toBeVisible();
    await user.click(
      within(screen.getByRole("navigation", { name: "文件夹路径" })).getByRole("button", { name: "Renamed" }),
    );
    expect(await screen.findByRole("heading", { name: "Renamed" })).toBeVisible();
    expect(tracks).toBe(2);
    expect(sources).toBe(fails ? 3 : 2);
  });

  it.each(["account", "generation", "save"])("discards a retired source response (%s)", async (kind) => {
    const source = { spaceId: "space:shared", spaceKind: "shared" as const, folderId: "folder:music" };
    const song = track("file:relocated", { folder: "Old" });
    let sourceReads = 0;
    let scans = 0;
    let changedAccount = false;
    let writes = 0;
    const nextPath = kind === "account" ? "New Account" : kind === "save" ? "Saved Settings" : "Most Recent";
    let oldSignal: AbortSignal | undefined;
    const { promise: ready, resolve: release } = deferred();
    server.use(...musicHandlers({ tracks: [song] }));
    server.use(
      http.put("/api/v1/music/sources", ({ response }) => {
        writes++;
        return response(200).json({ custom: true, items: [{ ...source, path: nextPath }] });
      }),
      http.get("/api/v1/music/sources", async ({ request, response }) => {
        const call = ++sourceReads;
        if (call === 2) {
          oldSignal = request.signal;
          await ready;
        }
        const path = call === 1 ? "Old" : call === 2 ? "Retired" : nextPath;
        return response(200).json({ custom: true, items: [{ ...source, path }] });
      }),
      http.get("/api/v1/music/tracks", ({ response }) =>
        response(200).json({
          version: changedAccount ? 1 : scans === 0 ? 1 : scans === 1 ? 2 : 3,
          items: [
            { ...song, folder: changedAccount || scans > 1 || (kind === "save" && scans === 1) ? nextPath : "Old" },
          ],
        }),
      ),
      http.post("/api/v1/music/library/scan", ({ response }) => {
        scans++;
        return response(202).json(musicStatus(1, { version: changedAccount ? 1 : kind === "save" ? 2 : scans + 1 }));
      }),
    );
    const panel = render(<MusicPanel userId="user:u1" />);
    const user = userEvent.setup();
    try {
      await waitFor(() => expect(oldSignal).toBeDefined());
      if (kind === "account") {
        await screen.findByText("音乐库已是最新");
        changedAccount = true;
        panel.rerender(<MusicPanel userId="user:u2" />);
      } else if (kind === "save") {
        await screen.findByText("音乐库已是最新");
        await user.click(screen.getByRole("button", { name: "音乐文件夹" }));
        await user.click(
          within(await screen.findByRole("dialog", { name: "音乐文件夹" })).getByRole("button", {
            name: "保存并重新整理",
          }),
        );
        expect(writes).toBe(1);
      } else {
        await user.click(await screen.findByRole("button", { name: "重新扫描音乐库" }));
      }
      await waitFor(() => expect(oldSignal?.aborted).toBe(true));
      await user.click(await screen.findByRole("button", { name: "文件夹" }));
      expect(await screen.findByRole("button", { name: new RegExp(`${nextPath}.*1 首`) })).toBeTruthy();
    } finally {
      await act(async () => release());
    }
    expect(screen.queryByRole("button", { name: /Retired/ })).toBeNull();
    if (kind === "save") expect(sourceReads).toBe(2);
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

it.each([
  ["我的收藏", "收藏的歌曲暂不可用", "还没有收藏", true],
  ["最近播放", "最近播放的歌曲暂不可用", "还没有播放记录", true],
  ["验收歌单", "歌单中的歌曲暂不可用", "歌单还是空的", true],
  ["我的收藏", "收藏的歌曲暂不可用", "还没有收藏", false],
  ["最近播放", "最近播放的歌曲暂不可用", "还没有播放记录", false],
  ["验收歌单", "歌单中的歌曲暂不可用", "歌单还是空的", false],
])("distinguishes empty collections in %s (%s / %s; saved: %s)", async (nav, unavailable, empty, saved) => {
  const missing = "file:outside-catalog";
  const stamp = "2026-10-10T00:00:00Z";
  server.use(
    ...musicHandlers({
      tracks: library,
      favorites: saved ? [{ trackId: missing, addedAt: stamp }] : [],
      recent: saved ? [{ trackId: missing, playedAt: stamp, plays: 1 }] : [],
      playlists: [
        {
          id: "playlist:checked",
          name: "验收歌单",
          trackIds: saved ? [missing] : [],
          createdAt: stamp,
          updatedAt: stamp,
        },
      ],
    }),
  );
  const user = userEvent.setup();
  render(<MusicPanel userId="user:u1" />);
  await screen.findByText(library[0].title);
  await user.click(screen.getByRole("button", { name: new RegExp(`^${nav}`) }));
  expect(await screen.findByText(saved ? unavailable : empty)).toBeTruthy();
  expect(screen.queryByText(saved ? empty : unavailable)).toBeNull();
  expect(screen.getByRole("button", { name: "播放全部" })).toBeDisabled();
  if (nav === "最近播放") expect(screen.queryByRole("button", { name: "清空记录" })).toBeNull();
  expect(screen.queryByText(missing)).toBeNull();
});

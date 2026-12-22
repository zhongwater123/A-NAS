import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http as rawHttp } from "msw";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { call, client, onSessionEnded, setSession, setWriteGate } from "../api/client";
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

  it.each([
    "restore",
    "replace",
    "skip",
    "settled-missing",
    "playing-omitted",
    "resume-omitted",
    "settled-empty",
    "release-late",
  ] as const)("handles a saved queue while a scan temporarily omits a track (%s)", async (action) => {
    const a = action === "release-late" ? { ...library[0], transcode: true } : library[0];
    const b = action === "playing-omitted" ? { ...library[1], transcode: true } : library[1];
    const mediaHandlers = new Map<MediaSessionAction, MediaSessionActionHandler>();
    const timers = action === "release-late" ? vi.spyOn(window, "setTimeout") : undefined;
    const latestRelease = () => timers?.mock.calls.findLast(([, delay]) => delay === 30_000)?.[0];
    let earlyRelease: (() => void) | undefined;
    if (action === "playing-omitted") {
      const previous = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
      Object.defineProperty(navigator, "mediaSession", {
        configurable: true,
        value: {
          setActionHandler: (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
            if (handler) mediaHandlers.set(action, handler);
            else mediaHandlers.delete(action);
          },
        },
      });
      onTestFinished(() => {
        if (previous) Object.defineProperty(navigator, "mediaSession", previous);
        else Reflect.deleteProperty(navigator, "mediaSession");
      });
    }
    const key = "a-nas.music.user:u1.player";
    const saved = {
      queue: [a.id, b.id, a.id],
      index: action === "skip" || action === "playing-omitted" || action === "resume-omitted" ? 1 : 2,
      position: 63,
      shuffle: false,
      repeat: "off",
      volume: 0.8,
      muted: false,
    };
    localStorage.setItem(key, JSON.stringify(saved));
    const src = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
    let tracksReads = 0;
    const { promise: finalCatalog, resolve: release } = deferred();
    server.use(...musicHandlers({ tracks: [b] }));
    server.use(
      http.get("/api/v1/music/tracks", async ({ response }) => {
        if (++tracksReads === 1) return response(200).json({ version: 2, items: [b] });
        await finalCatalog;
        const items =
          action === "settled-missing"
            ? [b]
            : action === "playing-omitted" || action === "resume-omitted"
              ? [a]
              : action === "settled-empty"
                ? []
                : [a, b];
        return response(200).json({ version: 3, items });
      }),
      http.post("/api/v1/music/library/scan", ({ response }) =>
        response(202).json(
          musicStatus(1, {
            version: 2,
            scan: { state: "scanning", done: 0, total: 1, startedAt: "2026-12-20T00:00:00Z" },
          }),
        ),
      ),
      http.get("/api/v1/music/library", ({ response }) =>
        response(200).json(
          musicStatus(2, {
            version: 3,
            scan: { state: "idle", done: 1, total: 1, finishedAt: "2026-12-20T00:00:01Z" },
          }),
        ),
      ),
    );
    render(<MusicPanel userId="user:u1" />);
    try {
      await waitFor(() => expect(tracksReads).toBe(2));
      expect(rowOf(b.title)).toBeInTheDocument();
      expect.soft(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject(saved);
      expect.soft(src.mock.calls.flat()).not.toContain("/api/v1/music/tracks/file%3Aa1/stream");
      expect.soft(played).toEqual([]);
      if (action === "release-late") {
        earlyRelease = latestRelease();
        act(() => earlyRelease?.());
      }
      if (action === "replace") {
        fireEvent.doubleClick(rowOf(b.title));
        await waitFor(() => expect(played.at(-1)).toContain("/api/v1/music/tracks/file%3Aa2/stream"));
      } else if (action === "skip" || action === "playing-omitted" || action === "resume-omitted") {
        const playback = screen.getByRole("contentinfo", { name: "播放控制" });
        await waitFor(() => expect(within(playback).getByText(b.title)).toBeInTheDocument());
        fireEvent.click(within(playback).getByRole("button", { name: "播放" }));
        await waitFor(() => expect(played.at(-1)).toContain("/api/v1/music/tracks/file%3Aa2/stream"));
        if (action === "skip") {
          const audio = src.mock.contexts.at(-1);
          expect(audio).toBeInstanceOf(HTMLAudioElement);
          fireEvent.click(within(playback).getByRole("button", { name: "下一首" }));
          await waitFor(() => expect(audio).not.toHaveAttribute("src"));
          expect(within(playback).getByRole("button", { name: "播放" })).toBeDisabled();
          expect(src.mock.calls.flat()).not.toContain("/api/v1/music/tracks/file%3Aa1/stream");
        }
      }
    } finally {
      release();
    }
    const playback = screen.getByRole("contentinfo", { name: "播放控制" });
    if (action === "settled-empty") {
      await waitFor(() => expect(screen.queryByText(b.title)).not.toBeInTheDocument());
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({ queue: [], index: -1, position: 0 });
      expect(played).toEqual([]);
      return;
    }
    if (action === "resume-omitted") {
      await waitFor(() => expect(rowOf(a.title)).toBeInTheDocument());
      expect(played).toHaveLength(1);
      const audio = src.mock.contexts.at(-1);
      if (!(audio instanceof HTMLAudioElement)) throw new Error("The retained audio element was not loaded");
      const paused = vi.spyOn(audio, "paused", "get").mockReturnValue(false);
      fireEvent.play(audio);
      fireEvent.click(within(playback).getByRole("button", { name: "暂停" }));
      paused.mockReturnValue(true);
      fireEvent.pause(audio);
      const playButton = within(playback).getByRole("button", { name: "播放" });
      expect(playButton).toBeEnabled();
      expect(played).toHaveLength(1);
      const sourceWrites = src.mock.calls.length;
      fireEvent.click(playButton);
      expect(played).toHaveLength(2);
      expect(played.at(-1)).toContain("/api/v1/music/tracks/file%3Aa2/stream");
      expect(src.mock.calls).toHaveLength(sourceWrites);
      return;
    }
    if (action === "playing-omitted") {
      await waitFor(() => expect(rowOf(a.title)).toBeInTheDocument());
      expect(played).toHaveLength(1);
      expect(src.mock.calls.flat()).not.toContain("/api/v1/music/tracks/file%3Aa1/stream");
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({ queue: saved.queue, index: 1 });
      const seek = mediaHandlers.get("seekto");
      expect(seek).toBeDefined();
      act(() => seek?.({ action: "seekto", seekTime: 70 }));
      expect(src.mock.calls.at(-1)?.[0]).toContain("/api/v1/music/tracks/file%3Aa2/stream?start=70");
      return;
    }
    if (action === "release-late") {
      await waitFor(() => expect(within(playback).getByText(a.title)).toBeInTheDocument());
      const audio = src.mock.contexts.at(-1);
      expect(audio).toHaveAttribute("src", "/api/v1/music/tracks/file%3Aa1/stream?start=63.000");
      const afterLoad = latestRelease();
      expect(afterLoad).toBeDefined();
      expect(afterLoad).not.toBe(earlyRelease);
      act(() => afterLoad?.());
      expect(audio).not.toHaveAttribute("src");
      expect(played).toEqual([]);
      fireEvent.click(within(playback).getByRole("button", { name: "播放" }));
      expect(played.at(-1)).toContain("/api/v1/music/tracks/file%3Aa1/stream?start=63");
      return;
    }
    if (action === "settled-missing") {
      await waitFor(() => expect(within(playback).getByText(b.title)).toBeInTheDocument());
      expect(within(playback).getByRole("slider", { name: "播放进度" })).toHaveAttribute("aria-valuenow", "0");
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({
        queue: [b.id],
        index: 0,
        position: 0,
      });
      expect(played).toEqual([]);
      return;
    }
    await waitFor(() => expect(rowOf(a.title)).toBeInTheDocument());
    if (action === "replace") {
      expect(within(playback).getByText(b.title)).toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({
        queue: [b.id],
        index: 0,
        position: 0,
      });
      expect(played).toHaveLength(1);
      expect(src.mock.calls.flat()).not.toContain("/api/v1/music/tracks/file%3Aa1/stream");
    } else if (action === "skip") {
      expect(within(playback).getByText(a.title)).toBeInTheDocument();
      expect(within(playback).getByRole("slider", { name: "播放进度" })).toHaveAttribute("aria-valuenow", "0");
      expect(played).toHaveLength(1);
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({ queue: saved.queue, index: 2 });
    } else {
      expect.soft(within(playback).queryByText(a.title)).toBeInTheDocument();
      expect.soft(within(playback).getByRole("slider", { name: "播放进度" })).toHaveAttribute("aria-valuenow", "63");
      expect.soft(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject(saved);
      expect(played).toEqual([]);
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

  it.each([0, 500])("holds focused lyrics through keyboard seeks with offset %i", async (offset) => {
    const audio: HTMLMediaElement[] = [];
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      audio.push(this);
      return Promise.resolve();
    });
    server.use(
      ...musicHandlers({ tracks: [track("file:l1", { title: "有歌词的歌", lyrics: true, durationMs: 200_000 })] }),
      http.get("/api/v1/music/tracks/{trackId}/lyrics", ({ response }) =>
        response(200).json({ text: `[offset:${-offset}]\n[00:01.00]第一句\n[00:05.00]第二句\n[00:10.00]第三句` }),
      ),
    );
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("有歌词的歌");
    fireEvent.doubleClick(rowOf("有歌词的歌"));
    fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
    const stage = await screen.findByRole("region", { name: "正在播放" });
    const first = await within(stage).findByRole("button", { name: "第一句" });
    const second = within(stage).getByRole("button", { name: "第二句" });
    const third = within(stage).getByRole("button", { name: "第三句" });
    const scrollTo = vi.fn();
    const lyricsList = first.closest("p")!.parentElement!;
    lyricsList.scrollTo = scrollTo;
    await waitFor(() => expect(audio.length).toBeGreaterThan(0));
    const playing = audio.at(-1)!;
    const tick = (time: number) => {
      playing.currentTime = time + offset / 1000;
      fireEvent.timeUpdate(playing);
    };

    first.focus();
    tick(6);
    expect(second.closest("p")).toHaveClass(styles.active);
    expect(first).toHaveFocus();
    expect(scrollTo).not.toHaveBeenCalled();

    await user.keyboard("{Enter}");
    expect(playing.currentTime).toBeCloseTo(1 + offset / 1000);
    expect(first.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).not.toHaveBeenCalled();

    // The currently focused lyric is already active; re-seeking it must not
    // resume automatic scrolling for a later, naturally advancing cue.
    await user.keyboard("{Enter}");
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-current", "true");
    expect(scrollTo).not.toHaveBeenCalled();

    tick(6);
    expect(second.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).not.toHaveBeenCalled();

    await user.click(first);
    expect(first.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    tick(6);
    expect(second.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).toHaveBeenCalledTimes(2);

    await user.keyboard("{Enter}");
    expect(first.closest("p")).toHaveClass(styles.active);
    tick(6);
    expect(second.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).toHaveBeenCalledTimes(2);

    first.blur();
    tick(11);
    expect(third.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).toHaveBeenCalledTimes(3);

    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    fireEvent.wheel(lyricsList);
    tick(1);
    expect(first.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).toHaveBeenCalledTimes(3);

    clock.mockReturnValue(now + 4000);
    tick(6);
    expect(scrollTo).toHaveBeenCalledTimes(4);
    fireEvent.touchMove(lyricsList);
    tick(11);
    expect(third.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).toHaveBeenCalledTimes(4);

    clock.mockReturnValue(now + 8000);
    tick(1);
    expect(scrollTo).toHaveBeenCalledTimes(5);
    clock.mockRestore();
  });

  it("lets new lyrics follow playback after a focused lyric retires on track change", async () => {
    const audio: HTMLMediaElement[] = [];
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      audio.push(this);
      return Promise.resolve();
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      ...musicHandlers({
        tracks: [
          track("file:l1", { title: "A 歌曲", lyrics: true, durationMs: 200_000 }),
          track("file:l2", { title: "B 歌曲", lyrics: true, durationMs: 200_000 }),
        ],
      }),
      http.post("/api/v1/music/plays", ({ response }) => response(204).empty()),
      http.get("/api/v1/music/tracks/{trackId}/lyrics", async ({ request, response }) => {
        const second = decodeURIComponent(new URL(request.url).pathname).includes("/file:l2/");
        if (second) await held;
        return response(200).json({
          text: second ? "[00:01.00]乙首行\n[00:05.00]乙次行" : "[00:01.00]甲首行\n[00:05.00]甲次行",
        });
      }),
    );
    try {
      render(<MusicPanel userId="user:u1" />);
      await screen.findByText("A 歌曲");
      fireEvent.doubleClick(rowOf("A 歌曲"));
      fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
      const stage = await screen.findByRole("region", { name: "正在播放" });
      const old = await within(stage).findByRole("button", { name: "甲首行" });
      await waitFor(() => expect(audio.length).toBeGreaterThan(0));
      old.focus();
      expect(old).toHaveFocus();

      expect(audio.at(-1)).toHaveAttribute("src", "/api/v1/music/tracks/file%3Al1/stream");
      const playCount = audio.length;
      fireEvent.ended(audio.at(-1)!);
      expect(await within(stage).findByText("正在载入歌词…")).toBeInTheDocument();
      expect(old).not.toBeInTheDocument();
      expect(old).not.toHaveFocus();

      release();
      const next = await within(stage).findByRole("button", { name: "乙次行" });
      const scrollTo = vi.fn();
      next.closest("p")!.parentElement!.scrollTo = scrollTo;
      await waitFor(() => expect(audio.length).toBeGreaterThan(playCount));
      const playing = audio.at(-1)!;
      expect(playing).toHaveAttribute("src", "/api/v1/music/tracks/file%3Al2/stream");
      playing.currentTime = 6;
      fireEvent.timeUpdate(playing);
      expect(next.closest("p")).toHaveClass(styles.active);
      expect(scrollTo).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  async function openNowPlaying(openerName: string) {
    server.use(
      ...musicHandlers({ tracks: [track("file:focus", { title: "焦点测试歌曲", lyrics: true })] }),
      http.get("/api/v1/music/tracks/{trackId}/lyrics", ({ response }) =>
        response(200).json({ text: "[00:01.00]合成歌词" }),
      ),
    );
    const user = userEvent.setup();
    const { rerender } = render(
      <>
        <MusicPanel userId="user:u1" />
        <button type="button">另一个应用</button>
      </>,
    );
    await screen.findByText("焦点测试歌曲");
    fireEvent.doubleClick(rowOf("焦点测试歌曲"));
    const opener = screen.getByRole("button", { name: openerName });
    opener.focus();
    await user.keyboard("{Enter}");
    const stage = await screen.findByRole("region", { name: "正在播放" });
    const close = within(stage).getByRole("button", { name: "收起正在播放" });
    return { user, opener, stage, close, rerender };
  }

  it("leaves lyrics open on an unconsumed Escape in a sibling application", async () => {
    const { user, stage } = await openNowPlaying("歌词");
    const lyric = await within(stage).findByRole("button", { name: "合成歌词" });
    lyric.focus();
    expect(lyric).toHaveFocus();
    const sibling = screen.getByRole("button", { name: "另一个应用" });
    const seen = vi.fn();
    sibling.addEventListener("keydown", seen);
    sibling.focus();
    expect(sibling).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(seen).toHaveBeenCalledOnce();
    expect(sibling).toHaveFocus();
    expect(stage).toBeInTheDocument();
  });

  it.each(["打开正在播放", "歌词"])("accepts immediate Escape from the still-focused %s opener", async (name) => {
    const { user, stage, opener } = await openNowPlaying(name);
    expect(opener).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(stage).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it.each([
    { openerName: "打开正在播放", key: "{Escape}" },
    { openerName: "歌词", key: "{Enter}" },
  ])("restores focus to the exact $openerName opener on $key dismissal", async ({ openerName, key }) => {
    const { user, opener, stage, close } = await openNowPlaying(openerName);
    const focused = key === "{Escape}" ? await within(stage).findByRole("button", { name: "合成歌词" }) : close;
    focused.focus();
    expect(focused).toHaveFocus();
    await user.keyboard(key);
    expect(stage).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("leaves Now Playing open when an inner control consumes Escape", async () => {
    const { user, opener, stage, close } = await openNowPlaying("歌词");
    close.addEventListener("keydown", (event) => event.preventDefault(), { once: true });
    close.focus();
    await user.keyboard("{Escape}");
    expect(stage).toBeInTheDocument();
    expect(close).toHaveFocus();
    expect(opener).not.toHaveFocus();
  });

  it("does not steal focus from the queue opener when leaving Now Playing", async () => {
    const { user, opener, stage } = await openNowPlaying("打开正在播放");
    const queue = screen.getByRole("button", { name: "播放队列" });
    queue.focus();
    await user.keyboard("{Enter}");
    expect(stage).not.toBeInTheDocument();
    expect(queue).toHaveFocus();
    expect(opener).not.toHaveFocus();
  });

  it("retires the old stage across an account change and return", async () => {
    const { opener, stage, close, rerender } = await openNowPlaying("歌词");
    close.focus();
    rerender(<MusicPanel userId="user:u2" />);
    expect(stage).not.toBeInTheDocument();
    expect(opener).not.toHaveFocus();
    rerender(<MusicPanel userId="user:u1" />);
    expect(screen.queryByRole("region", { name: "正在播放" })).not.toBeInTheDocument();
  });

  it("keeps the stage closed after the playing track disappears and a later track starts", async () => {
    const { user, opener, stage } = await openNowPlaying("歌词");
    const later = track("file:later", { title: "后来播放的歌曲" });
    server.use(
      http.post("/api/v1/music/library/scan", ({ response }) => response(202).json(musicStatus(1, { version: 2 }))),
      http.get("/api/v1/music/tracks", ({ response }) => response(200).json({ version: 2, items: [later] })),
    );
    await user.click(screen.getByRole("button", { name: "重新扫描音乐库" }));
    await screen.findByText(later.title);
    expect(stage).not.toBeInTheDocument();
    expect(opener).toBeDisabled();
    fireEvent.doubleClick(rowOf(later.title));
    expect(opener).toBeEnabled();
    expect(screen.queryByRole("region", { name: "正在播放" })).not.toBeInTheDocument();
    expect(opener).not.toHaveFocus();
  });

  it.each([
    ["-2400", "7.400"],
    ["+2400", "2.600"],
    ["+8000", null],
    ["-195000", "inert"],
    ["-210000", "inert"],
    ["+2400bad", "5.000"],
    ["0", "5.000"],
    ["bad", "5.000"],
    ["", "5.000"],
  ])("seeks to the LRC offset-adjusted timestamp (%s)", async (offset, start) => {
    const previousScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: vi.fn(), configurable: true, writable: true });
    onTestFinished(() => {
      if (previousScrollTo) Object.defineProperty(HTMLElement.prototype, "scrollTo", previousScrollTo);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
    });
    server.use(
      ...musicHandlers({
        tracks: [track("file:lrc", { title: "有偏移歌词", lyrics: true, transcode: true, durationMs: 200_000 })],
      }),
      http.get("/api/v1/music/tracks/{trackId}/lyrics", ({ response }) =>
        response(200).json({ text: `${offset ? `[offset:${offset}]\n` : ""}[00:05.00]第一句\n[00:12.00]第二句` }),
      ),
    );
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("有偏移歌词");
    fireEvent.doubleClick(rowOf("有偏移歌词"));
    await waitFor(() => expect(played.at(-1)).toMatch(/file%3Alrc\/stream$/));
    fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
    if (start === "inert") {
      const line = await screen.findByText("第一句");
      expect(line.closest("p")).not.toHaveClass(styles.active);
      expect(screen.queryByRole("button", { name: "第一句" })).toBeNull();
      const count = played.length;
      fireEvent.click(line);
      expect(played).toHaveLength(count);
      return;
    }
    const first = await screen.findByRole("button", { name: "第一句" });
    first.closest("p")!.parentElement!.scrollTo = vi.fn();
    fireEvent.click(first);
    expect(new URL(played.at(-1)!, "http://localhost").searchParams.get("start")).toBe(start);
  });

  it("waits for direct audio duration before shifted lyric seeking", async () => {
    server.use(
      ...musicHandlers({ tracks: [track("file:length", { title: "未知时长", lyrics: true, durationMs: 0 })] }),
      http.get("/api/v1/music/tracks/{trackId}/lyrics", ({ response }) =>
        response(200).json({ text: "[offset:-2400]\n[00:05.00]第一句" }),
      ),
    );
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("未知时长");
    fireEvent.doubleClick(rowOf("未知时长"));
    fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
    await screen.findByText("第一句");
    expect(screen.queryByRole("button", { name: "第一句" })).toBeNull();
    const audio = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts.at(-1) as HTMLMediaElement;
    expect(audio).toBeDefined();
    vi.spyOn(audio, "duration", "get").mockReturnValue(200);
    fireEvent(audio, new Event("durationchange"));
    const line = await screen.findByRole("button", { name: "第一句" });
    line.closest("p")!.parentElement!.scrollTo = vi.fn();
    fireEvent.click(line);
    expect(audio.currentTime).toBeCloseTo(7.4);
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

  it("ignores a queue drop when the dragged song started playing meanwhile", async () => {
    const [a, b, c] = library;
    const key = "a-nas.music.user:u1.player";
    const d = track("file:drag-tail", { title: "另一首待播歌曲" });
    const queue = [a.id, b.id, c.id, c.id, d.id];
    localStorage.setItem(key, JSON.stringify({ queue, index: 0, shuffle: false, repeat: "off", position: 0 }));
    server.use(
      ...musicHandlers({ tracks: [...library, d] }),
      http.post("/api/v1/music/plays", () => new HttpResponse(null, { status: 204 })),
    );
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    const player = screen.getByRole("contentinfo", { name: "播放控制" });
    expect(await within(player).findByText(a.title)).toBeTruthy();
    await user.click(within(player).getByRole("button", { name: "播放队列" }));
    const panel = await screen.findByRole("complementary", { name: "播放队列" });
    const upcoming = within(panel)
      .getByRole("button", { name: `播放 ${b.title}` })
      .closest("[draggable]")!;
    const drag = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: "",
      get types() {
        return [...drag.keys()];
      },
      getData: (type: string) => drag.get(type) ?? "",
      setData: (type: string, value: string) => drag.set(type, value),
    };
    await user.click(within(player).getByRole("button", { name: /^播放$/ }));
    fireEvent.dragStart(upcoming, { dataTransfer });
    expect(drag.size).toBe(1);
    const target = within(panel)
      .getByRole("button", { name: `播放 ${d.title}` })
      .closest("[draggable]")!;
    fireEvent.dragOver(target, { dataTransfer });
    expect(target).toHaveClass(styles.dropBefore);

    const audio = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts.at(-1) as HTMLMediaElement;
    fireEvent.ended(audio);
    expect(await within(player).findByText(b.title)).toBeTruthy();
    const nextTarget = within(panel)
      .getByRole("button", { name: `播放 ${d.title}` })
      .closest("[draggable]")!;
    expect(nextTarget).not.toHaveClass(styles.dropBefore);
    fireEvent.dragOver(nextTarget, { dataTransfer });
    expect(nextTarget).not.toHaveClass(styles.dropBefore);
    fireEvent.drop(panel, { dataTransfer });
    expect(within(panel).getAllByRole("button", { name: `播放 ${c.title}` })[0]).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue, index: 1 });

    const stillUpcoming = within(panel)
      .getAllByRole("button", { name: `播放 ${c.title}` })[0]
      .closest("[draggable]")!;
    fireEvent.dragStart(stillUpcoming, { dataTransfer });
    await user.click(within(stillUpcoming as HTMLElement).getByRole("button", { name: `从队列移除 ${c.title}` }));
    fireEvent.drop(panel, { dataTransfer });
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue: [a.id, b.id, c.id, d.id], index: 1 });

    const remaining = within(panel)
      .getByRole("button", { name: `播放 ${c.title}` })
      .closest("[draggable]")!;
    fireEvent.dragStart(remaining, { dataTransfer });
    fireEvent.drop(panel, { dataTransfer });
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue: [a.id, b.id, d.id, c.id], index: 1 });
  });

  it("keeps a pending drag valid when playback advances but its occurrence stays upcoming", async () => {
    const [a, b, c] = library;
    const d = track("file:advance-tail", { title: "新歌" });
    const key = "a-nas.music.user:u1.player";
    const queue = [a.id, b.id, c.id, d.id];
    localStorage.setItem(key, JSON.stringify({ queue, index: 0, shuffle: false, repeat: "off", position: 0 }));
    server.use(
      ...musicHandlers({ tracks: [...library, d] }),
      http.post("/api/v1/music/plays", () => new HttpResponse(null, { status: 204 })),
    );
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    const player = screen.getByRole("contentinfo", { name: "播放控制" });
    expect(await within(player).findByText(a.title)).toBeTruthy();
    await user.click(within(player).getByRole("button", { name: "播放队列" }));
    const panel = await screen.findByRole("complementary", { name: "播放队列" });
    await user.click(within(player).getByRole("button", { name: /^播放$/ }));
    const row = within(panel)
      .getByRole("button", { name: `播放 ${c.title}` })
      .closest("[draggable]")!;
    const drag = new Map<string, string>();
    const dataTransfer = {
      getData: (type: string) => drag.get(type) ?? "",
      setData: (type: string, value: string) => drag.set(type, value),
    };
    fireEvent.dragStart(row, { dataTransfer });
    const audio = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts.at(-1) as HTMLMediaElement;
    fireEvent.ended(audio);
    expect(await within(player).findByText(b.title)).toBeTruthy();
    fireEvent.drop(panel, { dataTransfer });
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue: [a.id, b.id, d.id, c.id], index: 1 });
  });

  it("rejects a queue drag retired by shuffle and unshuffle", async () => {
    const [a, b, c] = library;
    const d = track("file:advance-tail", { title: "新歌" });
    const key = "a-nas.music.user:u1.player";
    const queue = [a.id, b.id, c.id, d.id];
    localStorage.setItem(key, JSON.stringify({ queue, index: 0, shuffle: false, repeat: "off", position: 0 }));
    server.use(
      ...musicHandlers({ tracks: [...library, d] }),
      http.post("/api/v1/music/plays", () => new HttpResponse(null, { status: 204 })),
    );
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    const player = screen.getByRole("contentinfo", { name: "播放控制" });
    expect(await within(player).findByText(a.title)).toBeTruthy();
    await user.click(within(player).getByRole("button", { name: "播放队列" }));
    const panel = await screen.findByRole("complementary", { name: "播放队列" });
    await user.click(within(player).getByRole("button", { name: /^播放$/ }));
    const row = within(panel)
      .getByRole("button", { name: `播放 ${c.title}` })
      .closest("[draggable]")!;
    const drag = new Map<string, string>();
    const dataTransfer = {
      getData: (type: string) => drag.get(type) ?? "",
      setData: (type: string, value: string) => drag.set(type, value),
    };
    fireEvent.dragStart(row, { dataTransfer });
    const shuffle = within(player).getByRole("button", { name: "随机播放" });
    await user.click(shuffle);
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ shuffle: true });
    await user.click(shuffle);
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue, index: 0, shuffle: false });
    fireEvent.drop(panel, { dataTransfer });
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue, index: 0 });
  });

  it("rejects a queue drag retired by repeat-all wrap", async () => {
    const [a, b, c] = library;
    const d = track("file:advance-tail", { title: "新歌" });
    const key = "a-nas.music.user:u1.player";
    const queue = [a.id, b.id, c.id, d.id];
    localStorage.setItem(key, JSON.stringify({ queue, index: 1, shuffle: false, repeat: "all", position: 0 }));
    server.use(
      ...musicHandlers({ tracks: [...library, d] }),
      http.post("/api/v1/music/plays", () => new HttpResponse(null, { status: 204 })),
    );
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    const player = screen.getByRole("contentinfo", { name: "播放控制" });
    expect(await within(player).findByText(b.title)).toBeTruthy();
    await user.click(within(player).getByRole("button", { name: "播放队列" }));
    const panel = await screen.findByRole("complementary", { name: "播放队列" });
    await user.click(within(player).getByRole("button", { name: /^播放$/ }));
    const row = within(panel)
      .getByRole("button", { name: `播放 ${c.title}` })
      .closest("[draggable]")!;
    const drag = new Map<string, string>();
    const dataTransfer = {
      getData: (type: string) => drag.get(type) ?? "",
      setData: (type: string, value: string) => drag.set(type, value),
    };
    fireEvent.dragStart(row, { dataTransfer });
    const audio = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts.at(-1) as HTMLMediaElement;
    for (const next of [c, d, a]) {
      fireEvent.ended(audio);
      expect(await within(player).findByText(next.title)).toBeTruthy();
    }
    fireEvent.drop(panel, { dataTransfer });
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue, index: 0 });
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
    const { promise: saving, resolve: release } = deferred();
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

  it("keeps the latest same-song favorite intent after the older write and after reload", async () => {
    const [first, second] = library;
    const user = userEvent.setup();
    const saved = new Set<string>();
    const writes: Array<[string, boolean]> = [];
    const completed: Array<[string, boolean]> = [];
    const { promise: held, resolve: release } = deferred();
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
    } finally {
      held.resolve();
    }
    expect(await song.findByRole("button", { name: refused ? "收藏" : "取消收藏" })).toBeEnabled();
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

  describe("playlist removal", () => {
    const [a, b, c] = library.map((song) => song.id);
    const offline = "file:offline";
    const date = "2026-10-10T00:00:00Z";
    const list = { id: "playlist:1", name: "夜跑", trackIds: [a, b, c], createdAt: date, updatedAt: date };
    const other = { ...list, id: "playlist:2", name: "午后", trackIds: [c] };

    async function openList(trackIds = list.trackIds) {
      server.use(...musicHandlers({ tracks: library, playlists: [{ ...list, trackIds }, other] }));
      render(<MusicPanel userId="user:u1" />);
      fireEvent.click(await screen.findByRole("button", { name: /夜跑/ }));
    }

    function recordEdits(ready?: Promise<void>) {
      const writes: string[][] = [];
      server.use(
        http.patch("/api/v1/music/playlists/{playlistId}", async ({ request, response }) => {
          const { trackIds = [] } = await request.json();
          writes.push(trackIds);
          if (ready) await ready;
          return response(200).json({ ...list, trackIds });
        }),
      );
      return writes;
    }

    function beginDrag(row: HTMLElement) {
      const items = new Map<string, string>();
      const dataTransfer = {
        get types() {
          return [...items.keys()];
        },
        setData: (type: string, value: string) => items.set(type, value),
        getData: (type: string) => items.get(type) ?? "",
        setDragImage: vi.fn(),
      };
      fireEvent.dragStart(row, { dataTransfer });
      return dataTransfer;
    }

    function remove(row: HTMLElement) {
      fireEvent.contextMenu(row);
      fireEvent.click(screen.getByRole("menuitem", { name: "从歌单移除" }));
    }

    function append(name: RegExp) {
      fireEvent.contextMenu(rowOf("晴天"));
      fireEvent.click(screen.getByRole("menuitem", { name: "添加到歌单" }));
      fireEvent.click(screen.getByRole("menuitem", { name }));
    }

    it("removes selected slots across hidden entries and duplicates, then undoes only after confirmation", async () => {
      const original = [offline, a, offline, b, a, c];
      const kept = [offline, a, offline, c];
      const saving = deferred();
      const writes = recordEdits(saving.promise);
      await openList(original);
      const [, first, second, third] = screen.getAllByRole("row");
      expect(within(first).getByText("晴天")).toBeTruthy();
      expect(within(third).getByText("晴天")).toBeTruthy();
      fireEvent.click(second);
      fireEvent.click(third, { ctrlKey: true });
      remove(third);
      try {
        await waitFor(() => expect(writes).toHaveLength(1));
        expect(writes[0]).toEqual(kept);
        expect(screen.queryByText(/已从“夜跑”移除/)).toBeNull();
        expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
      } finally {
        saving.resolve();
      }
      expect(await screen.findByText("已从“夜跑”移除 2 首")).toBeTruthy();
      expect(screen.getByText(/2 首暂不可用/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "撤销" }));
      await waitFor(() => expect(writes).toEqual([kept, original]));
      expect(screen.getAllByRole("row")).toHaveLength(5);
      expect(played).toEqual([]);
    });

    it("does not replace a playlist from a stale list after an append commits without a response", async () => {
      const original = [offline, a, b, offline, c];
      const freshName = "夜跑（同步后）";
      let committed = [...original];
      const writes: string[][] = [];
      const appends: string[] = [];
      const held = deferred();
      let checks = 0;
      await openList(original);
      server.use(
        http.post("/api/v1/music/playlists/{playlistId}/tracks", async ({ params, request, response }) => {
          const { trackIds } = await request.json();
          appends.push(params.playlistId);
          if (params.playlistId === other.id) return response(200).json({ ...other, trackIds: [c, ...trackIds] });
          committed = [...committed, ...trackIds];
          return HttpResponse.error();
        }),
        http.patch("/api/v1/music/playlists/{playlistId}", async ({ request, response }) => {
          const { trackIds = [] } = await request.json();
          writes.push(trackIds);
          committed = trackIds;
          return response(200).json({ ...list, name: freshName, trackIds });
        }),
        rawHttp.get(new URL("/api/v1/music/playlists", window.location.origin).href, async () => {
          switch (++checks) {
            case 1:
              await held.promise;
              return HttpResponse.json({ error: { code: "request_failed", message: "暂不可用" } }, { status: 503 });
            case 2:
              return HttpResponse.json({ items: [{ id: list.id }, other] });
            case 3:
              return HttpResponse.json({
                items: [{ ...list, updatedAt: "2026-10-11T00:00:00Z", trackIds: original }, other],
              });
            case 4: {
              const actual = { ...list, trackIds: committed };
              return HttpResponse.json({ items: [actual, actual, other] });
            }
            default:
              return HttpResponse.json({ items: [{ ...list, name: freshName, trackIds: committed }, other] });
          }
        }),
      );
      append(/夜跑/);
      await screen.findByText("歌单修改未确认，请查看当前内容");
      expect(committed).toEqual([...original, a]);
      remove(rowOf("以父之名"));
      expect(screen.getByText("请先查看歌单当前内容")).toBeTruthy();
      const check = () => fireEvent.click(screen.getByRole("button", { name: "查看歌单状态" }));
      try {
        check();
        await screen.findByText("正在读取歌单当前内容。");
        check();
        await waitFor(() => expect(checks).toBe(1));
        append(/午后/);
        await screen.findByText("已加入歌单“午后”");
        expect(writes).toEqual([]);
      } finally {
        held.resolve();
      }
      await screen.findByText("暂未读取到有效的歌单内容，仍未解除编辑限制。");

      check();
      await waitFor(() => expect(checks).toBe(2));
      await screen.findByText("暂未读取到有效的歌单内容，仍未解除编辑限制。");
      check();
      await screen.findByText("还未看到预期的歌单内容，暂不能继续编辑。");
      expect(checks).toBe(3);
      expect(within(screen.getByRole("grid")).getAllByText("晴天")).toHaveLength(1);
      remove(rowOf("以父之名"));
      expect(writes).toEqual([]);
      check();
      await waitFor(() => expect(checks).toBe(4));
      await screen.findByText("还未看到预期的歌单内容，暂不能继续编辑。");
      expect(within(screen.getByRole("grid")).getAllByText("晴天")).toHaveLength(1);

      check();
      await screen.findByText("已读取歌单当前内容，可以继续编辑");
      expect(checks).toBe(5);
      expect(appends).toEqual([list.id, other.id]);
      expect(writes).toEqual([]);
      expect(within(screen.getByRole("grid")).getAllByText("晴天")).toHaveLength(2);
      expect(screen.getByText(/2 首暂不可用/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: /午后/ }));
      expect(rowOf("晴天")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /夜跑/ }));
      remove(rowOf("以父之名"));
      await screen.findByText(`已从“${freshName}”移除 1 首`);
      expect(writes).toEqual([[offline, a, offline, c, a]]);
      expect(committed).toEqual([offline, a, offline, c, a]);
    });

    it("allows a later edit after a definite missing-track refusal and keeps confirmed server-prefix changes", async () => {
      let appends = 0;
      const writes = recordEdits();
      await openList();
      server.use(
        http.post("/api/v1/music/playlists/{playlistId}/tracks", ({ response }) => {
          if (++appends === 1) {
            return response(404).json({ error: { code: "not_found", message: "not found" } });
          }
          return response(200).json({ ...list, trackIds: [offline, a, b, c, a] });
        }),
      );
      append(/夜跑/);
      await screen.findByText("内容已不存在");
      expect(screen.queryByRole("button", { name: "查看歌单状态" })).toBeNull();

      append(/夜跑/);
      await screen.findByText("已加入歌单“夜跑”");
      expect(within(screen.getByRole("grid")).getAllByText("晴天")).toHaveLength(2);
      expect(screen.getByText(/1 首暂不可用/)).toBeTruthy();
      remove(rowOf("以父之名"));
      await screen.findByText("已从“夜跑”移除 1 首");
      expect(writes).toEqual([[offline, a, c, a]]);
    });

    it("checks the written name or order without requiring unrelated server fields to stay the same", async () => {
      const tracksAfterRename = [offline, a, b, c, a];
      const renamed = { ...list, name: "夜间慢跑", trackIds: tracksAfterRename };
      const writes: Array<{ name?: string; trackIds?: string[] }> = [];
      let checks = 0;
      await openList();
      server.use(
        http.patch("/api/v1/music/playlists/{playlistId}", async ({ request, response }) => {
          const change = await request.json();
          writes.push(change);
          if (change.name) return HttpResponse.error();
          return response(200).json({ ...renamed, name: "夜跑歌单", trackIds: change.trackIds ?? [] });
        }),
        http.get("/api/v1/music/playlists", ({ response }) => {
          checks++;
          return response(200).json({ items: [renamed, other] });
        }),
      );
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "重命名歌单" }));
      const dialog = within(screen.getByRole("dialog", { name: "重命名歌单" }));
      const name = dialog.getByRole("textbox", { name: "歌单名称" });
      await user.clear(name);
      await user.type(name, renamed.name);
      await user.click(dialog.getByRole("button", { name: "保存" }));
      await screen.findByText("歌单修改未确认，请查看当前内容");
      expect(screen.getByRole("heading", { name: "夜跑" })).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "查看歌单状态" }));
      await screen.findByRole("heading", { name: renamed.name });
      expect(within(screen.getByRole("grid")).getAllByText("晴天")).toHaveLength(2);

      remove(rowOf("以父之名"));
      await screen.findByText("已从“夜跑歌单”移除 1 首");
      expect(screen.getByRole("heading", { name: "夜跑歌单" })).toBeTruthy();
      expect(writes).toEqual([{ name: renamed.name }, { trackIds: [offline, a, c, a] }]);
      expect(checks).toBe(1);
    });

    it("reports current absence without retrying a deletion with an unexpected positive response", async () => {
      let deletes = 0;
      let checks = 0;
      await openList();
      server.use(
        rawHttp.delete(new URL(`/api/v1/music/playlists/${list.id}`, window.location.origin).href, () => {
          deletes++;
          return HttpResponse.json(list, { status: 200 });
        }),
        http.get("/api/v1/music/playlists", ({ response }) =>
          response(200).json({ items: ++checks === 1 ? [list, other] : [other] }),
        ),
      );
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "删除歌单" }));
      const dialog = within(screen.getByRole("dialog", { name: "删除歌单" }));
      await user.click(dialog.getByRole("button", { name: "删除" }));
      await screen.findByText("歌单修改未确认，请查看当前内容");
      expect(screen.getByRole("button", { name: "删除歌单" })).toBeDisabled();
      await user.click(screen.getByRole("button", { name: "查看歌单状态" }));
      await screen.findByText("还未看到预期的歌单内容，暂不能继续编辑。");
      expect(screen.getByRole("button", { name: /夜跑/ })).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "查看歌单状态" }));
      await screen.findByText("当前列表已没有这个歌单");
      expect(screen.queryByRole("button", { name: /夜跑/ })).toBeNull();
      expect(screen.getByRole("button", { name: /午后/ })).toBeTruthy();
      expect(screen.queryByText("已删除歌单“夜跑”")).toBeNull();
      expect({ deletes, checks }).toEqual({ deletes: 1, checks: 2 });
    });

    it("does not overwrite a later append with an old undo", async () => {
      const writes = recordEdits();
      server.use(
        http.post("/api/v1/music/playlists/{playlistId}/tracks", async ({ request, response }) => {
          const { trackIds } = await request.json();
          return response(200).json({ ...list, trackIds: [a, c, ...trackIds] });
        }),
      );
      await openList();
      remove(rowOf("以父之名"));
      const undo = await screen.findByRole("button", { name: "撤销" });
      append(/夜跑/);
      expect(await screen.findByText("已加入歌单“夜跑”")).toBeTruthy();
      fireEvent.click(undo);
      expect(screen.getByText(/无法撤销这次移除/)).toBeTruthy();
      expect(writes).toEqual([[a, c]]);
      expect(within(screen.getByRole("grid")).getAllByText("晴天")).toHaveLength(2);
    });

    it("reorders visible tracks around hidden slots and expires the older undo", async () => {
      const writes = recordEdits();
      await openList([offline, a, b, c]);
      remove(rowOf("以父之名"));
      const undo = await screen.findByRole("button", { name: "撤销" });
      fireEvent.drop(rowOf("晴天"), { dataTransfer: beginDrag(rowOf("Lantern Light")) });
      await waitFor(() => expect(writes).toHaveLength(2));
      fireEvent.click(undo);
      expect(screen.getByText(/无法撤销这次移除/)).toBeTruthy();
      expect(writes).toEqual([
        [offline, a, c],
        [offline, c, a],
      ]);
      expect(within(screen.getAllByRole("row")[1]).getByText("Lantern Light")).toBeTruthy();
      expect(played).toEqual([]);
    });

    it.each([
      {
        failure: "removal",
        original: [offline, a, b, offline, b, c],
        removed: [offline, a, offline, b, c],
        reordered: [offline, c, a, b, offline, b],
      },
      {
        failure: "undo",
        original: [offline, a, b, c],
        removed: [offline, a, c],
        reordered: [offline, c, a],
      },
    ])("ignores a stale drag after a failed $failure without blocking a fresh reorder", async (fixture) => {
      const undoing = fixture.failure === "undo";
      const saving = deferred();
      const writes: string[][] = [];
      server.use(
        http.patch("/api/v1/music/playlists/{playlistId}", async ({ request, response }) => {
          const { trackIds = [] } = await request.json();
          writes.push(trackIds);
          if (writes.length === (undoing ? 2 : 1)) {
            await saving.promise;
            return response(422).json({ error: { code: "validation_failed", message: "invalid" } });
          }
          return response(200).json({ ...list, trackIds });
        }),
      );
      await openList(fixture.original);
      remove(rowOf("以父之名"));
      let dataTransfer: ReturnType<typeof beginDrag>;
      let source: HTMLElement;
      try {
        if (undoing) {
          fireEvent.click(await screen.findByRole("button", { name: "撤销" }));
          source = rowOf("晴天");
          fireEvent.click(source);
          fireEvent.click(rowOf("Lantern Light"), { ctrlKey: true });
        } else {
          // After the first copy was hidden, the second "以父之名" reused its DOM row.
          source = rowOf("以父之名");
        }
        dataTransfer = beginDrag(source);
      } finally {
        saving.resolve();
      }
      expect(await screen.findByText("填写的内容不符合要求")).toBeTruthy();
      expect(rowOf(undoing ? "晴天" : "以父之名")).toBe(source);

      fireEvent.drop(rowOf(undoing ? "Lantern Light" : "晴天"), { dataTransfer });
      expect(within(screen.getAllByRole("row")[1]).getByText("晴天")).toBeTruthy();

      fireEvent.drop(rowOf("晴天"), { dataTransfer: beginDrag(rowOf("Lantern Light")) });
      const expected = undoing ? [fixture.removed, fixture.original] : [fixture.removed];
      await waitFor(() => expect(writes).toEqual([...expected, fixture.reordered]));
      expect(within(screen.getAllByRole("row")[1]).getByText("Lantern Light")).toBeTruthy();
    });

    it("keeps other playlists editable and reports a delayed failure without offering undo", async () => {
      const saving = deferred();
      const appends: string[] = [];
      server.use(
        http.patch("/api/v1/music/playlists/{playlistId}", async ({ response }) => {
          await saving.promise;
          return response(422).json({ error: { code: "validation_failed", message: "invalid" } });
        }),
        http.post("/api/v1/music/playlists/{playlistId}/tracks", ({ params, response }) => {
          appends.push(params.playlistId);
          return response(200).json({ ...other, trackIds: [c, a] });
        }),
      );
      await openList();
      remove(rowOf("以父之名"));
      try {
        append(/夜跑/);
        expect(screen.getByText(/这个歌单正在保存/)).toBeTruthy();
        append(/午后/);
        expect(await screen.findByText("已加入歌单“午后”")).toBeTruthy();
        expect(appends).toEqual([other.id]);
      } finally {
        saving.resolve();
      }
      expect(await screen.findByText("填写的内容不符合要求")).toBeTruthy();
      expect(rowOf("以父之名")).toBeTruthy();
      expect(screen.queryByText(/已从“夜跑”移除/)).toBeNull();
      expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /午后/ }));
      expect(rowOf("晴天")).toBeTruthy();
    });

    it.each([
      { problem: "wrong playlist", receipt: { ...other, trackIds: [a, c] } },
      { problem: "wrong order", receipt: { ...list, trackIds: [c, a] } },
    ])("rejects a successful response with the $problem", async ({ receipt }) => {
      server.use(http.patch("/api/v1/music/playlists/{playlistId}", ({ response }) => response(200).json(receipt)));
      await openList();
      remove(rowOf("以父之名"));
      expect(await screen.findByText(/歌单修改未确认/)).toBeTruthy();
      expect(rowOf("以父之名")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
      expect(screen.queryByText(/已从“夜跑”移除/)).toBeNull();
    });

    it("keeps the confirmed removal if undo fails", async () => {
      const writes: string[][] = [];
      server.use(
        http.patch("/api/v1/music/playlists/{playlistId}", async ({ request, response }) => {
          const { trackIds = [] } = await request.json();
          writes.push(trackIds);
          return writes.length === 1 ? response(200).json({ ...list, trackIds }) : HttpResponse.error();
        }),
      );
      await openList();
      remove(rowOf("以父之名"));
      fireEvent.click(await screen.findByRole("button", { name: "撤销" }));
      expect(await screen.findByText("歌单修改未确认，请查看当前内容")).toBeTruthy();
      expect(screen.getByRole("button", { name: "查看歌单状态" })).toBeTruthy();
      expect(screen.queryByText("以父之名")).toBeNull();
      expect(writes).toEqual([
        [a, c],
        [a, b, c],
      ]);
    });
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

it.each([false, true])("recovers an uncertain playlist through GET alone (malformed reply: %s)", async (malformed) => {
  const user = userEvent.setup();
  const stamp = "2026-10-10T00:00:00Z";
  const records: { id: string; name: string; trackIds: string[]; createdAt: string; updatedAt: string }[] = [];
  let gets = 0;
  let posts = 0;
  server.use(...musicHandlers({ tracks: library }));
  server.use(
    rawHttp.get("*/api/v1/music/playlists", () => {
      gets++;
      if (gets === 2) {
        if (malformed) return HttpResponse.json({ items: [records[0], records[0]] });
        return HttpResponse.json({ error: { code: "service_unavailable" } }, { status: 503 });
      }
      return HttpResponse.json({ items: records });
    }),
    rawHttp.post("*/api/v1/music/playlists", async ({ request }) => {
      const { name, trackIds } = (await request.json()) as { name: string; trackIds: string[] };
      posts++;
      const created = {
        id: `playlist:${posts}`,
        name: name.replace(/^\u0085|\u0085$/g, ""),
        trackIds,
        createdAt: stamp,
        updatedAt: stamp,
      };
      records.push(created);
      if (posts === 1 && malformed) return HttpResponse.json(created, { status: 202 });
      if (posts === 1)
        return HttpResponse.json(
          { error: { code: "service_unavailable", message: "Synthetic receipt missing" } },
          { status: 503 },
        );
      return HttpResponse.json(created, { status: 201 });
    }),
  );
  render(<MusicPanel userId="user:u1" />);
  await screen.findByText("Lantern Light");
  const create = async () => {
    fireEvent.contextMenu(rowOf("Lantern Light"));
    await user.click(screen.getByRole("menuitem", { name: "添加到歌单" }));
    await user.click(screen.getByRole("menuitem", { name: "新建歌单…" }));
    fireEvent.change(screen.getByRole("textbox", { name: "歌单名称" }), { target: { value: "\u0085夜跑\u0085" } });
    await user.click(screen.getByRole("button", { name: "创建" }));
  };
  const getObserved = () => call(client.GET("/api/v1/music/playlists"));
  await create();
  await waitFor(() => expect(posts).toBe(1));
  await screen.findByRole("button", { name: "关闭提示" });
  expect(gets).toBe(1);
  expect(screen.queryByRole("button", { name: /夜跑/ })).not.toBeInTheDocument();
  const check = screen.getByRole("button", { name: "核对歌单" });
  await user.click(check);
  await waitFor(() => expect(check).toBeEnabled());
  expect(gets).toBe(2);
  expect(posts).toBe(1);
  await user.click(check);
  await screen.findByRole("button", { name: /夜跑/ });
  expect(gets).toBe(3);
  expect(posts).toBe(1);
  await create();
  await waitFor(() => expect(screen.getAllByRole("button", { name: /夜跑/ })).toHaveLength(2));
  expect(gets).toBe(3);
  expect(posts).toBe(2);
  const after = (await getObserved()).items;
  expect(after.map(({ id }) => id)).toEqual(["playlist:1", "playlist:2"]);
  expect(after.map(({ name, trackIds }) => [name, trackIds])).toEqual([
    ["夜跑", ["file:b1"]],
    ["夜跑", ["file:b1"]],
  ]);
});

it("aborts a pending creation check when its music window closes", async () => {
  const user = userEvent.setup();
  const read = deferred<void>();
  let signal: AbortSignal | undefined;
  let reads = 0;
  let posts = 0;
  server.use(...musicHandlers({ tracks: library }));
  server.use(
    rawHttp.get("*/api/v1/music/playlists", async ({ request }) => {
      if (++reads > 1) {
        signal = request.signal;
        await read.promise;
      }
      return HttpResponse.json({ items: [] });
    }),
    rawHttp.post("*/api/v1/music/playlists", () => {
      posts++;
      return HttpResponse.error();
    }),
  );
  const music = render(<MusicPanel userId="user:u1" />);
  await screen.findByText("Lantern Light");
  await user.click(screen.getByRole("button", { name: "新建歌单" }));
  await user.type(screen.getByRole("textbox", { name: "歌单名称" }), "旅行");
  await user.click(screen.getByRole("button", { name: "创建" }));
  await user.click(await screen.findByRole("button", { name: "核对歌单" }));
  try {
    await waitFor(() => expect(signal).toBeDefined());
    music.unmount();
    expect(signal?.aborted).toBe(true);
    expect(posts).toBe(1);
  } finally {
    read.resolve();
  }
});

it("does not admit playlist creation before the initial playlist read settles", async () => {
  const user = userEvent.setup();
  const read = deferred<void>();
  let started = false;
  let posts = 0;
  server.use(...musicHandlers({ tracks: library }));
  server.use(
    rawHttp.get("*/api/v1/music/playlists", async () => {
      started = true;
      await read.promise;
      return HttpResponse.json({ items: [] });
    }),
    rawHttp.post("*/api/v1/music/playlists", () => {
      posts++;
      return HttpResponse.json(
        {
          id: "playlist:ready",
          name: "打开后",
          trackIds: [],
          createdAt: "2026-10-10T00:00:00Z",
          updatedAt: "2026-10-10T00:00:00Z",
        },
        { status: 201 },
      );
    }),
  );
  render(<MusicPanel userId="user:u1" />);
  try {
    await waitFor(() => expect(started).toBe(true));
    // The catalog opens first; creation waits for the playlist read itself.
    await screen.findByText("Lantern Light");
    expect(screen.getByText("正在读取歌单…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新建歌单" })).toBeNull();
    expect(screen.queryByRole("button", { name: "新建第一个歌单" })).toBeNull();
    expect(posts).toBe(0);
    read.resolve();
    const create = await screen.findByRole("button", { name: "新建歌单" });
    expect(create).toBeEnabled();
    await user.click(create);
    await user.type(screen.getByRole("textbox", { name: "歌单名称" }), "打开后");
    await user.click(screen.getByRole("button", { name: "创建" }));
    await screen.findByRole("button", { name: "打开后" });
    expect(posts).toBe(1);
  } finally {
    read.resolve();
  }
});

it("does not overwrite a known playlist renamed while recovering a create receipt", async () => {
  const user = userEvent.setup();
  const stamp = "2026-10-10T00:00:00Z";
  const before = { id: "playlist:known", name: "旧名字", trackIds: [], createdAt: stamp, updatedAt: stamp };
  const created = { ...before, id: "playlist:unseen", name: "刚创建的歌单" };
  const read = deferred<void>();
  let reads = 0;
  let posts = 0;
  server.use(...musicHandlers({ tracks: library }));
  server.use(
    rawHttp.get("*/api/v1/music/playlists", async () => {
      if (++reads === 1) return HttpResponse.json({ items: [before] });
      await read.promise;
      return HttpResponse.json({ items: [before, created] });
    }),
    rawHttp.post("*/api/v1/music/playlists", () => {
      posts++;
      return HttpResponse.error();
    }),
    rawHttp.patch("*/api/v1/music/playlists/:playlistId", () => HttpResponse.json({ ...before, name: "最新名字" })),
  );
  render(<MusicPanel userId="user:u1" />);
  try {
    await screen.findByRole("button", { name: "旧名字" });
    await user.click(screen.getByTitle("新建歌单"));
    await user.type(screen.getByRole("textbox", { name: "歌单名称" }), created.name);
    await user.click(screen.getByRole("button", { name: "创建" }));
    await user.click(await screen.findByRole("button", { name: "核对歌单" }));
    await waitFor(() => expect(reads).toBe(2));
    await user.click(screen.getByRole("button", { name: "旧名字" }));
    await user.click(screen.getByRole("button", { name: "重命名歌单" }));
    const dialog = within(screen.getByRole("dialog", { name: "重命名歌单" }));
    await user.clear(dialog.getByRole("textbox", { name: "歌单名称" }));
    await user.type(dialog.getByRole("textbox", { name: "歌单名称" }), "最新名字");
    await user.click(dialog.getByRole("button", { name: "保存" }));
    await screen.findByRole("button", { name: "最新名字" });
    read.resolve();
    await screen.findByRole("button", { name: created.name });
    expect(screen.getByRole("button", { name: "最新名字" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "旧名字" })).toBeNull();
    expect(posts).toBe(1);
    expect(reads).toBe(2);
  } finally {
    read.resolve();
  }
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

it("keeps the chosen duplicate occurrence when shuffle is switched on and back off", async () => {
  const [a, b, c] = library;
  const queue = [a.id, b.id, a.id, c.id];
  const key = "a-nas.music.user:u1.player";
  localStorage.setItem(
    key,
    JSON.stringify({
      queue,
      index: 2,
      shuffle: false,
      repeat: "off",
      position: 63,
    }),
  );
  server.use(...musicHandlers({ tracks: library }));
  const user = userEvent.setup();
  render(<MusicPanel userId="user:u1" />);
  const panel = within(screen.getByRole("contentinfo", { name: "播放控制" }));
  const shuffle = panel.getByRole("button", { name: "随机播放" });
  await panel.findByText(a.title);
  await user.click(shuffle);
  await user.click(shuffle);
  const saved = JSON.parse(localStorage.getItem(key)!);
  expect(saved).toMatchObject({ queue, index: 2, shuffle: false });
  expect(played).toEqual([]);
  await user.click(panel.getByRole("button", { name: "下一首" }));
  expect(await panel.findByText(c.title)).toBeInTheDocument();
});

it("keeps the later occurrence after removing the other copy and reopening music", async () => {
  const [a, b, c] = library;
  const key = "a-nas.music.user:u1.player";
  localStorage.setItem(
    key,
    JSON.stringify({
      original: [a.id, b.id, a.id, c.id],
      queue: [a.id, c.id, a.id, b.id],
      originalPositions: [2, 3, 0, 1],
      index: 0,
      shuffle: true,
      repeat: "off",
      position: 63,
    }),
  );
  server.use(...musicHandlers({ tracks: library }));
  const user = userEvent.setup();
  const mounted = render(<MusicPanel userId="user:u1" />);
  const controls = () => within(screen.getByRole("contentinfo", { name: "播放控制" }));
  await controls().findByText(a.title);
  await user.click(controls().getByRole("button", { name: "播放队列" }));
  const queue = within(await screen.findByRole("complementary", { name: "播放队列" }));
  await user.click(queue.getByRole("button", { name: `从队列移除 ${a.title}` }));
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      original: [b.id, a.id, c.id],
      originalPositions: [1, 2, 0],
      index: 0,
    }),
  );
  mounted.unmount();
  render(<MusicPanel userId="user:u1" />);
  await controls().findByText(a.title);
  await user.click(controls().getByRole("button", { name: "随机播放" }));
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue: [b.id, a.id, c.id], index: 1, shuffle: false });
  expect(played).toEqual([]);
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

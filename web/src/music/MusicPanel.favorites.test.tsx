import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http as rawHttp } from "msw";
import { describe, expect, it, vi } from "vitest";

import { setWriteGate } from "../api/client";
import { deferred } from "../test/deferred";
import { musicFavorites, musicHandlers } from "../test/handlers/music";
import { apiError, http, server } from "../test/server";
import * as api from "./api";
import { dragType } from "./context";
import { MusicPanel } from "./MusicPanel";
import { library, rowOf, setupMusicPanel } from "./testMusicPanel";

const { played } = setupMusicPanel();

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
});

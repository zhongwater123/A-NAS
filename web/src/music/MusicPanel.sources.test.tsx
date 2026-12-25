import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { deferred } from "../test/deferred";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { library, setupMusicPanel } from "./testMusicPanel";
import { track } from "./testTracks";

setupMusicPanel();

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
});

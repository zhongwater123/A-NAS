import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http as rawHttp } from "msw";
import { describe, expect, it, vi } from "vitest";

import { call, client } from "../api/client";
import { deferred } from "../test/deferred";
import { musicHandlers, musicPlaylists } from "../test/handlers/music";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { library, rowOf, setupMusicPanel } from "./testMusicPanel";

const { played } = setupMusicPanel();

describe("MusicPanel", () => {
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

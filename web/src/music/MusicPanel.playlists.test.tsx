import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, type RequestHandler } from "msw";
import { describe, expect, it } from "vitest";

import { deferred } from "../test/deferred";
import { musicPlaylists } from "../test/handlers/music";
import { http, server } from "../test/server";
import type { Playlist } from "./api";
import {
  chooseFromMenu,
  drag,
  failsOnce,
  failure,
  goTo,
  grab,
  library,
  openMusic,
  playlist,
  press,
  rowOf,
  setupMusicPanel,
  titles,
} from "./testMusicPanel";

setupMusicPanel();

const [a, b, c] = library.map((song) => song.id);
const offline = "file:offline";
const list = playlist("playlist:1", "夜跑", [a, b, c]);
const other = playlist("playlist:2", "午后", [c]);

async function openList(trackIds = list.trackIds, ...handlers: RequestHandler[]) {
  await openMusic({ playlists: [{ ...list, trackIds }, other] }, ...handlers);
  await goTo("夜跑");
}

// savesOrder records the orders sent and the version each was made from, and
// answers with reply, or as the NAS would: with the playlist at a new version.
function savesOrder(reply?: () => Response | void | Promise<void>) {
  const writes: string[][] = [];
  const madeFrom: string[] = [];
  const handler = http.patch("/api/v1/music/playlists/{playlistId}", async ({ request }) => {
    const { trackIds = [], updatedAt = "" } = await request.json();
    writes.push(trackIds);
    madeFrom.push(updatedAt);
    return (await reply?.()) ?? Response.json({ ...list, trackIds, updatedAt: version(writes.length) });
  });
  return { writes, madeFrom, handler };
}
const version = (n: number) => `2026-10-11T00:00:0${n}Z`;
const lists = (...items: Playlist[]) => Response.json({ items });

const remove = (title: string) => chooseFromMenu(title, "从歌单移除");
const append = (title: string, to: RegExp) => chooseFromMenu(title, "添加到歌单", to);

describe("making a playlist", () => {
  const fromMenu = async () => {
    chooseFromMenu("Lantern Light", "添加到歌单");
    // Moving from the menu to its submenu must not close the submenu.
    await userEvent.click(await screen.findByRole("menuitem", { name: "新建歌单…" }));
  };
  const answer = async (name: string) => {
    expect(await screen.findByRole("textbox", { name: "歌单名称" })).toHaveFocus();
    await userEvent.keyboard(`${name}{Enter}`);
  };

  it.each([
    { from: "a song's menu", ask: fromMenu, trackIds: [c], says: "已创建“夜跑”，加入了 1 首" },
    {
      from: "a song dragged there",
      ask: () => drag(rowOf("Lantern Light"), () => screen.getByRole("button", { name: "新建第一个歌单" })),
      trackIds: [c],
      says: "已创建“夜跑”，加入了 1 首",
    },
    { from: "the sidebar", ask: () => press(screen, "新建歌单"), trackIds: [], says: "已创建歌单“夜跑”" },
  ])("from $from", async ({ ask, trackIds, says }) => {
    const { created, handler } = musicPlaylists();
    await openMusic({}, handler);
    await ask();
    await answer("夜跑");
    expect(await screen.findByText(says)).toBeVisible();
    expect(created).toEqual([{ name: "夜跑", trackIds }]);
    expect(screen.getByRole("button", { name: /^夜跑/ })).toBeVisible();
  });

  it("without an answer, with the list unread, holds back another and more songs until the list is read", async () => {
    const saved = [other];
    let added = 0;
    await openMusic(
      {},
      http.get("/api/v1/music/playlists", () => lists(...saved)),
      http.post("/api/v1/music/playlists", async ({ request }) => {
        const { name, trackIds } = await request.json();
        saved.push(playlist("playlist:made", name, trackIds ?? []));
        server.use(failsOnce("playlists"));
        return HttpResponse.error();
      }),
      http.post("/api/v1/music/playlists/{playlistId}/tracks", async ({ request, response }) => {
        added++;
        return response(200).json({ ...other, trackIds: [c, ...(await request.json()).trackIds] });
      }),
    );
    await fromMenu();
    await answer("夜跑");
    expect(await screen.findByText("没有收到 NAS 的答复，列表也没有更新")).toBeVisible();
    expect(screen.getByText("歌单列表没有更新")).toBeVisible();
    append("晴天", /午后/);
    await fromMenu();
    expect(screen.getAllByText("歌单列表没有更新")).toHaveLength(3);
    expect(screen.queryByRole("textbox", { name: "歌单名称" })).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "重新读取" })[0]);
    expect(await screen.findByRole("button", { name: /^夜跑/ })).toBeVisible();
    append("晴天", /午后/);
    expect(await screen.findByText("已加入歌单“午后”")).toBeVisible();
    expect([saved.length, added]).toEqual([2, 1]);
  });
});

describe("removing and reordering", () => {
  it("removes the chosen copies around songs the library lost, and undoes that once it is saved", async () => {
    const original = [offline, a, offline, b, a, c];
    const saving = deferred();
    const { writes, madeFrom, handler } = savesOrder(() => saving.promise);
    await openList(original, handler);
    expect(screen.getByText(/ · 2 首暂不可用 · /)).toBeVisible();
    const [, , second, third] = screen.getAllByRole("row");
    fireEvent.click(second);
    fireEvent.click(third, { ctrlKey: true });
    fireEvent.contextMenu(third);
    fireEvent.click(screen.getByRole("menuitem", { name: "从歌单移除" }));
    await waitFor(() => expect(writes).toEqual([[offline, a, offline, c]]));
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    append("晴天", /夜跑/);
    expect(screen.getByText("这个歌单正在保存，请稍后再试")).toBeVisible();
    saving.resolve();
    expect(await screen.findByText("已从“夜跑”移除 2 首")).toBeVisible();
    expect(titles()).toEqual(["晴天", "Lantern Light"]);
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(writes).toEqual([[offline, a, offline, c], original]));
    expect(madeFrom).toEqual([list.updatedAt, version(1)]);
    await waitFor(() => expect(titles()).toEqual(["晴天", "以父之名", "晴天", "Lantern Light"]));
  });

  it("puts a dragged song before another, around songs the library lost", async () => {
    const { writes, handler } = savesOrder();
    await openList([offline, a, b, c], handler);
    drag(rowOf("Lantern Light"), () => rowOf("晴天"));
    await waitFor(() => expect(writes).toEqual([[offline, c, a, b]]));
    expect(titles()).toEqual(["Lantern Light", "晴天", "以父之名"]);
  });

  it("ignores a drag that began before a removal was saved", async () => {
    const saving = deferred();
    const { writes, handler } = savesOrder(() => saving.promise);
    await openList(list.trackIds, handler);
    remove("晴天");
    const dataTransfer = grab(rowOf("Lantern Light"));
    saving.resolve();
    await screen.findByText("已从“夜跑”移除 1 首");
    fireEvent.drop(rowOf("以父之名"), { dataTransfer });
    drag(rowOf("Lantern Light"), () => rowOf("以父之名"));
    await waitFor(() =>
      expect(writes).toEqual([
        [b, c],
        [c, b],
      ]),
    );
  });

  // What the NAS holds is read again after every failure, and the next change starts from it.
  it.each([
    { reply: () => failure(422, "validation_failed"), says: "填写的内容不符合要求" },
    { reply: () => failure(409, "playlist_changed"), says: "歌单已更改，请核对后再操作" },
    { reply: () => HttpResponse.error(), says: "没有收到 NAS 的答复，请核对列表" },
    { reply: () => Response.json({ ...list, trackIds: [c, a] }), says: "没有收到 NAS 的答复，请核对列表" },
  ])("shows the songs the NAS holds after a removal that failed: $says", async ({ reply, says }) => {
    const { writes, madeFrom, handler } = savesOrder(reply);
    await openList(list.trackIds, handler);
    server.use(
      http.get("/api/v1/music/playlists", () => lists({ ...list, trackIds: [c, b, a], updatedAt: version(9) }, other)),
    );
    remove("以父之名");
    expect(await screen.findByText(says)).toBeVisible();
    await waitFor(() => expect(titles()).toEqual(["Lantern Light", "以父之名", "晴天"]));
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    remove("以父之名");
    await waitFor(() =>
      expect(writes).toEqual([
        [a, c],
        [c, a],
      ]),
    );
    expect(madeFrom).toEqual([list.updatedAt, version(9)]);
  });

  it("puts a dragged song back when neither the NAS nor the list answered", async () => {
    await openList(list.trackIds, savesOrder(() => HttpResponse.error()).handler);
    server.use(failsOnce("playlists"));
    drag(rowOf("Lantern Light"), () => rowOf("晴天"));
    expect(await screen.findByText("没有收到 NAS 的答复，列表也没有更新")).toBeVisible();
    await waitFor(() => expect(titles()).toEqual(["晴天", "以父之名", "Lantern Light"]));
    expect(screen.queryByText("歌单列表没有更新")).toBeNull();
  });

  it("keeps an order being saved while another playlist's failure reads the list again", async () => {
    const saving = deferred();
    const { writes, handler } = savesOrder(() => saving.promise);
    await openList(
      list.trackIds,
      handler,
      http.post("/api/v1/music/playlists/{playlistId}/tracks", () => HttpResponse.error()),
    );
    drag(rowOf("Lantern Light"), () => rowOf("晴天"));
    await waitFor(() => expect(writes).toHaveLength(1));
    append("晴天", /午后/);
    expect(await screen.findByText("没有收到 NAS 的答复，请核对列表")).toBeVisible();
    expect(titles()).toEqual(["Lantern Light", "晴天", "以父之名"]);
    saving.resolve();
  });
});

it("shows a playlist as the NAS saved it when songs are added, with what was added elsewhere", async () => {
  await openList(
    list.trackIds,
    http.post("/api/v1/music/playlists/{playlistId}/tracks", async ({ request, response }) =>
      response(200).json({ ...list, trackIds: [offline, a, c, ...(await request.json()).trackIds] }),
    ),
  );
  append("晴天", /夜跑/);
  expect(await screen.findByText("已加入歌单“夜跑”")).toBeVisible();
  await waitFor(() => expect(titles()).toEqual(["晴天", "Lantern Light", "晴天"]));
});

describe("the playlist itself", () => {
  it("is drawn from the covers of its first four albums", async () => {
    const tracks = [1, 2, 3, 4, 5].map((n) => ({
      ...library[0],
      id: `file:${n}`,
      albumId: `${n}`,
      coverId: `cover:${n}`,
    }));
    await openMusic({ tracks, playlists: [{ ...list, trackIds: tracks.map((song) => song.id) }] });
    const covers = (await screen.findByRole("button", { name: /^夜跑/ })).querySelectorAll("img");
    expect(Array.from(covers, (image) => image.src)).toEqual(
      [1, 2, 3, 4].map((n) => expect.stringContaining(`cover%3A${n}`)),
    );
  });

  it("takes a new name", async () => {
    const user = userEvent.setup();
    const names: Array<string | undefined> = [];
    await openList(
      list.trackIds,
      http.patch("/api/v1/music/playlists/{playlistId}", async ({ request, response }) => {
        const { name = "" } = await request.json();
        names.push(name);
        return response(200).json({ ...list, name });
      }),
    );
    await user.click(screen.getByRole("button", { name: "重命名歌单" }));
    const field = screen.getByRole("textbox", { name: "歌单名称" });
    expect(field).toHaveValue("夜跑");
    await user.clear(field);
    await user.type(field, "夜间慢跑{Enter}");
    expect(await screen.findByRole("heading", { name: "夜间慢跑" })).toBeVisible();
    expect(names).toEqual(["夜间慢跑"]);
  });

  it("is deleted only after a yes, also when the NAS says that it is gone already", async () => {
    const user = userEvent.setup();
    const replies = [() => HttpResponse.error(), () => failure(404, "not_found")];
    let deletes = 0;
    await openList(
      list.trackIds,
      http.delete("/api/v1/music/playlists/{playlistId}", () => replies[deletes++]()),
    );
    const answer = async (button: string) => {
      await user.click(screen.getByRole("button", { name: "删除歌单" }));
      await user.click(within(screen.getByRole("dialog", { name: "删除歌单" })).getByRole("button", { name: button }));
    };
    await answer("取消");
    expect(deletes).toBe(0);
    await answer("删除");
    expect(await screen.findByText("没有收到 NAS 的答复，请核对列表")).toBeVisible();
    expect(screen.getByRole("button", { name: /^夜跑/ })).toBeVisible();
    await answer("删除");
    expect(await screen.findByText("已删除歌单“夜跑”")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^夜跑/ })).toBeNull();
    expect(deletes).toBe(2);
  });
});

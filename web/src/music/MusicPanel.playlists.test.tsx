import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, type RequestHandler, http as rawHttp } from "msw";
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

// savesOrder records the orders sent and answers each with reply, or as the NAS would.
function savesOrder(
  reply = (trackIds: string[]): Response | Promise<Response> => Response.json({ ...list, trackIds }),
) {
  const writes: string[][] = [];
  const handler = http.patch("/api/v1/music/playlists/{playlistId}", async ({ request }) => {
    const { trackIds = [] } = await request.json();
    writes.push(trackIds);
    return reply(trackIds);
  });
  return { writes, handler };
}

// answers gives one reply after another, the last one for good.
const answers = (...replies: Array<() => Response>) => {
  let asked = 0;
  return () => replies[Math.min(asked++, replies.length - 1)]();
};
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

  it("whose answer was lost is looked up before another can be made", async () => {
    const made: Playlist[] = [];
    await openMusic(
      {},
      http.get("/api/v1/music/playlists", () => lists(...made)),
      http.post("/api/v1/music/playlists", async ({ request }) => {
        const { name, trackIds } = await request.json();
        made.push(playlist("playlist:made", name, trackIds ?? []));
        return HttpResponse.error();
      }),
    );
    await fromMenu();
    await answer("夜跑");
    await screen.findByRole("button", { name: "核对歌单" });
    await fromMenu();
    expect(await screen.findByText("请先核对歌单")).toBeVisible();
    server.use(failsOnce("playlists"));
    await press(screen, "核对歌单");
    expect(await screen.findByText("未能读取歌单，请重试核对。")).toBeVisible();
    await press(screen, "核对歌单");
    expect(await screen.findByRole("button", { name: /^夜跑/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: "核对歌单" })).toBeNull();
    expect(made).toHaveLength(1);
  });
});

describe("removing and reordering", () => {
  it("removes the chosen copies around songs the library lost, and undoes that once it is saved", async () => {
    const original = [offline, a, offline, b, a, c];
    const saving = deferred();
    const { writes, handler } = savesOrder(async (trackIds) => {
      await saving.promise;
      return Response.json({ ...list, trackIds });
    });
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
    expect(titles()).toEqual(["晴天", "以父之名", "晴天", "Lantern Light"]);
  });

  it("puts a dragged song before another, around songs the library lost", async () => {
    const { writes, handler } = savesOrder();
    await openList([offline, a, b, c], handler);
    drag(rowOf("Lantern Light"), () => rowOf("晴天"));
    await waitFor(() => expect(writes).toEqual([[offline, c, a, b]]));
    expect(titles()).toEqual(["Lantern Light", "晴天", "以父之名"]);
  });

  it("ignores a drag that began before a refused removal brought a song back", async () => {
    const saving = deferred();
    const { writes, handler } = savesOrder(async () => {
      await saving.promise;
      return failure(422, "validation_failed");
    });
    await openList(list.trackIds, handler);
    remove("以父之名");
    const dataTransfer = grab(rowOf("Lantern Light"));
    saving.resolve();
    await screen.findByText("填写的内容不符合要求");
    fireEvent.drop(rowOf("晴天"), { dataTransfer });
    drag(rowOf("Lantern Light"), () => rowOf("晴天"));
    await waitFor(() =>
      expect(writes).toEqual([
        [a, c],
        [c, a, b],
      ]),
    );
  });

  // A refusal is final. Any other answer than the order sent leaves the result unknown.
  it.each([
    { reply: () => failure(422, "validation_failed"), says: "填写的内容不符合要求", unknown: false },
    { reply: () => failure(404, "not_found"), says: "内容已不存在", unknown: false },
    { reply: () => failure(503), says: "歌单修改未确认，请查看当前内容", unknown: true },
    {
      reply: () => Response.json({ ...other, trackIds: [a, c] }),
      says: "歌单修改未确认，请查看当前内容",
      unknown: true,
    },
    {
      reply: () => Response.json({ ...list, trackIds: [c, a] }),
      says: "歌单修改未确认，请查看当前内容",
      unknown: true,
    },
  ])("brings a song back whose removal failed: $says", async ({ reply, says, unknown }) => {
    const { writes, handler } = savesOrder(reply);
    await openList(list.trackIds, handler);
    remove("以父之名");
    expect(await screen.findByText(says)).toBeVisible();
    expect(titles()).toEqual(["晴天", "以父之名", "Lantern Light"]);
    expect(screen.queryByText(/已从“夜跑”移除/)).toBeNull();
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    remove("以父之名");
    if (unknown) expect(screen.getByText("请先查看歌单当前内容")).toBeVisible();
    await waitFor(() => expect(writes).toHaveLength(unknown ? 1 : 2));
  });
});

describe("adding songs", () => {
  it("keeps what was added elsewhere, and outdates the undo of an earlier removal", async () => {
    const { writes, handler } = savesOrder();
    await openList(
      list.trackIds,
      handler,
      http.post("/api/v1/music/playlists/{playlistId}/tracks", async ({ request, response }) =>
        response(200).json({ ...list, trackIds: [offline, a, c, ...(await request.json()).trackIds] }),
      ),
    );
    remove("以父之名");
    const undo = await screen.findByRole("button", { name: "撤销" });
    append("晴天", /夜跑/);
    expect(await screen.findByText("已加入歌单“夜跑”")).toBeVisible();
    fireEvent.click(undo);
    expect(screen.getByText("歌单已有其他操作，无法撤销这次移除")).toBeVisible();
    remove("Lantern Light");
    await waitFor(() =>
      expect(writes).toEqual([
        [a, c],
        [offline, a, a],
      ]),
    );
  });

  it("whose answer was lost blocks this playlist until its current songs are read", async () => {
    let saved = [a, b, c];
    const { writes, handler } = savesOrder();
    await openList(
      saved,
      handler,
      http.post("/api/v1/music/playlists/{playlistId}/tracks", async ({ params, request }) => {
        const { trackIds } = await request.json();
        if (params.playlistId === other.id) return Response.json({ ...other, trackIds: [c, ...trackIds] });
        saved = [...saved, ...trackIds];
        return HttpResponse.error();
      }),
    );
    append("晴天", /夜跑/);
    await screen.findByText("歌单修改未确认，请查看当前内容");
    append("晴天", /午后/);
    expect(await screen.findByText("已加入歌单“午后”")).toBeVisible();

    server.use(
      rawHttp.get(
        "*/api/v1/music/playlists",
        answers(
          () => failure(503),
          () => HttpResponse.json({ items: [{ id: list.id }, other] }),
          () => lists(list, other),
          () => lists({ ...list, trackIds: saved }, other),
        ),
      ),
    );
    for (const says of [
      "暂未读取到有效的歌单内容，仍未解除编辑限制。",
      "暂未读取到有效的歌单内容，仍未解除编辑限制。",
      "还未看到预期的歌单内容，暂不能继续编辑。",
    ]) {
      fireEvent.click(screen.getByRole("button", { name: "查看歌单状态" }));
      await screen.findByText("正在读取歌单当前内容。");
      expect(await screen.findByText(says)).toBeVisible();
      remove("以父之名");
      expect(writes).toEqual([]);
    }
    fireEvent.click(screen.getByRole("button", { name: "查看歌单状态" }));
    expect(await screen.findByText("已读取歌单当前内容，可以继续编辑")).toBeVisible();
    expect(titles()).toEqual(["晴天", "以父之名", "Lantern Light", "晴天"]);
    remove("以父之名");
    await waitFor(() => expect(writes).toEqual([[a, c, a]]));
  });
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

  it("is deleted only after a yes, and stays while the answer is unknown", async () => {
    const user = userEvent.setup();
    let deletes = 0;
    await openList(
      list.trackIds,
      http.delete("/api/v1/music/playlists/{playlistId}", ({ params, response }) => {
        deletes++;
        return params.playlistId === other.id ? response(204).empty() : failure(503);
      }),
    );
    const answer = async (button: string) => {
      await user.click(screen.getByRole("button", { name: "删除歌单" }));
      await user.click(within(screen.getByRole("dialog", { name: "删除歌单" })).getByRole("button", { name: button }));
    };
    await answer("取消");
    expect(deletes).toBe(0);
    await answer("删除");
    await screen.findByText("歌单修改未确认，请查看当前内容");
    expect(screen.getByRole("button", { name: "删除歌单" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "查看歌单状态" }));
    expect(await screen.findByText("还未看到预期的歌单内容，暂不能继续编辑。")).toBeVisible();
    expect(screen.getByRole("button", { name: /^夜跑/ })).toBeVisible();
    server.use(http.get("/api/v1/music/playlists", () => lists(other)));
    await press(screen, "查看歌单状态");
    expect(await screen.findByText("当前列表已没有这个歌单")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^夜跑/ })).toBeNull();

    await goTo("午后");
    await answer("删除");
    expect(await screen.findByText("已删除歌单“午后”")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^午后/ })).toBeNull();
    expect(deletes).toBe(2);
  });
});

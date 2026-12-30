import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { familyRecord } from "../test/handlers/family";
import { asset } from "../test/handlers/photos";
import { http, server } from "../test/server";
import {
  accepted,
  choose,
  dialogOf,
  failing,
  openBoard,
  openFamily,
  type Place,
  press,
  refuse,
  serve,
  setupFamily,
  unavailable,
  writes,
} from "./testFamily";

setupFamily();

// held is an answer the test gives when it wants to.
function held() {
  let release = () => {};
  const answer = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { answer, release: () => act(async () => release()) };
}
const cursorOf = (request: Request) => new URL(request.url).searchParams.get("cursor") ?? "";

describe("the message wall", () => {
  const wallPath = "/api/v1/family/babies/{babyId}/wall";
  const letter = (id: string, text: string) => ({
    id,
    text,
    authorId: "user:mom",
    authorName: "mom",
    createdAt: "2026-10-02T10:00:00Z",
  });
  const earlier = letter("c_earlier", "原先的信");
  const older = letter("c_older", "更早的信");
  const sent = letter("c_sent", "新的信");

  async function openWall(...handlers: Parameters<typeof serve>[1][]) {
    serve({}, ...handlers);
    openFamily({ intent: { board: "family" } });
    return within((await screen.findByRole("heading", { name: "留言墙" })).parentElement!);
  }
  const letters = (wall: Place) => wall.queryAllByRole("listitem").map((row) => row.querySelector("p")?.textContent);
  const field = (wall: Place) => wall.getByRole("textbox", { name: "留言" });
  const write = async (wall: Place, text: string) => {
    await userEvent.type(field(wall), text);
    await press(wall, "留言");
  };

  it("says when it could not be read, and that it is empty only after a read that says so", async () => {
    const wall = await openWall(failing("/api/v1/family/babies/baby_1/wall"));
    expect(await wall.findByRole("alert")).toHaveTextContent(`暂时无法读取留言：${unavailable}`);
    expect(wall.queryByText("还没有留言。")).toBeNull();
    await press(wall, "重试读取留言");
    expect(await wall.findByText("还没有留言。")).toBeVisible();
    expect(wall.queryByRole("alert")).toBeNull();
  });

  it("sends a letter once at a double press, and again under its key until it is changed", async () => {
    const answers = [held(), held()];
    const wall = await openWall(
      http.post(wallPath, async ({ response }) => {
        await answers[writes.length - 1]?.answer;
        return writes.length < 3 ? HttpResponse.error() : response(201).json(sent);
      }),
    );
    const button = wall.getByRole("button", { name: "留言" });
    const lose = async (reply: number) => {
      await waitFor(() => expect(button).toBeDisabled());
      await waitFor(() => expect(writes).toHaveLength(reply + 1));
      await answers[reply].release();
      await waitFor(() => expect(button).toBeEnabled());
    };
    await userEvent.type(field(wall), "新的信");
    // Both presses arrive before the button is drawn as disabled.
    fireEvent.click(button);
    fireEvent.click(button);
    await lose(0);
    await userEvent.click(button);
    await lose(1);
    await write(wall, "！");
    await waitFor(() => expect(letters(wall)).toEqual(["新的信"]));
    expect(field(wall)).toHaveValue("");
    const [first, , last] = writes.map(([, body]) => (body as { requestKey: string }).requestKey);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(last).not.toBe(first);
    const request = (text: string, requestKey: string) => [
      "POST /api/v1/family/babies/baby_1/wall",
      { text, requestKey },
    ];
    expect(writes).toEqual([request("新的信", first), request("新的信", first), request("新的信！", last)]);
  });

  it("keeps what is written while a letter is on its way, and clears one sent after the board was left", async () => {
    const answers = [held(), held()];
    const wall = await openWall(
      http.get(wallPath, ({ response }) => response(200).json({ items: [earlier] })),
      http.post(wallPath, async ({ response }) => {
        await answers[writes.length - 1].answer;
        return response(201).json(sent);
      }),
    );
    await write(wall, "新的信");
    await waitFor(() => expect(writes).toHaveLength(1));
    await userEvent.clear(field(wall));
    await userEvent.type(field(wall), "另一封");
    await answers[0].release();
    await waitFor(() => expect(letters(wall)).toEqual(["新的信", "原先的信"]));
    expect(field(wall)).toHaveValue("另一封");

    await press(wall, "留言");
    await waitFor(() => expect(writes).toHaveLength(2));
    await openBoard("时间线");
    await answers[1].release();
    await openBoard("家人");
    await waitFor(() => expect(screen.getByRole("textbox", { name: "留言" })).toHaveValue(""));
  });

  it("keeps a letter sent before the wall was read, when that read fails and is tried again", async () => {
    const first = held();
    let reads = 0;
    const wall = await openWall(
      http.get(wallPath, async ({ response }) => {
        if (++reads === 1) await first.answer;
        return reads < 3
          ? response.untyped(refuse(503, "family_unavailable"))
          : response(200).json({ items: [sent, earlier] });
      }),
      http.post(wallPath, ({ response }) => response(201).json(sent)),
    );
    await write(wall, "新的信");
    await waitFor(() => expect(letters(wall)).toEqual(["新的信"]));
    await first.release();
    await press(wall, "重试读取留言");
    await waitFor(() => expect(letters(wall)).toEqual(["新的信", "原先的信"]));
  });

  it("deletes a letter without calling the wall empty, and reads the older ones after a failure", async () => {
    let tries = 0;
    const wall = await openWall(
      http.get(wallPath, ({ request, response }) => {
        if (cursorOf(request) !== "more") return response(200).json({ items: [earlier], next: "more" });
        return ++tries === 1
          ? response.untyped(refuse(503, "family_unavailable"))
          : response(200).json({ items: [older] });
      }),
      accepted,
    );
    await choose(wall, "留言操作", "删除留言");
    await waitFor(() => expect(letters(wall)).toEqual([]));
    expect(writes).toEqual([["DELETE /api/v1/family/comments/c_earlier"]]);
    expect(wall.queryByText("还没有留言。")).toBeNull();
    await press(wall, "读取更早的留言");
    expect(await wall.findByText(`暂时无法读取更早的留言：${unavailable}`)).toBeVisible();
    await press(wall, "读取更早的留言");
    await waitFor(() => expect(letters(wall)).toEqual(["更早的信"]));
    expect(wall.queryByRole("button", { name: "读取更早的留言" })).toBeNull();
  });

  it("hides every letter once access is lost, also after a retry that fails, and takes no more", async () => {
    let heads = 0;
    const wall = await openWall(
      http.get(wallPath, ({ request, response }) => {
        const cursor = cursorOf(request);
        if (cursor === "more") return response(200).json({ items: [older], next: "last" });
        if (cursor) return response.untyped(refuse(403, "forbidden"));
        return ++heads === 1 ? response(200).json({ items: [earlier], next: "more" }) : HttpResponse.error();
      }),
    );
    await press(wall, "读取更早的留言");
    await waitFor(() => expect(letters(wall)).toEqual(["原先的信", "更早的信"]));
    await press(wall, "读取更早的留言");
    expect(await wall.findByRole("alert")).toHaveTextContent("暂时无法读取留言：只有家长或添加它的人可以这样做");
    expect(letters(wall)).toEqual([]);
    await press(wall, "重试读取留言");
    await waitFor(() => expect(heads).toBe(2));
    await waitFor(() => expect(wall.getByRole("button", { name: "重试读取留言" })).toBeEnabled());
    expect(letters(wall)).toEqual([]);
    await userEvent.type(field(wall), "新的信");
    expect(wall.getByRole("button", { name: "留言" })).toBeDisabled();
  });
});

describe("the timeline", () => {
  const recordsPath = "/api/v1/family/babies/{babyId}/records";
  // serveTimeline holds five entries, two to a page, and what is written; a
  // cursor is the last entry of the page before. answer may put its own reply
  // before a page's.
  function serveTimeline(answer: (cursor: string) => Response | undefined | Promise<Response | undefined>) {
    const entry = (id: string) => familyRecord({ id, text: id, authorId: "user:mom" });
    const entries = ["一", "二", "三", "四", "五"].map(entry);
    serve(
      {},
      http.get(recordsPath, async ({ request, response }) => {
        const cursor = cursorOf(request);
        const refused = await answer(cursor);
        if (refused) return response.untyped(refused as never);
        const from = entries.findIndex(({ id }) => id === cursor) + 1;
        const records = entries.slice(from, from + 2);
        return response(200).json({ records, next: from + 2 < entries.length ? records[1].id : undefined });
      }),
      http.post(recordsPath, ({ response }) => {
        entries.unshift(entry("新"));
        return response(201).json(entries[0]);
      }),
    );
    openFamily();
  }
  const texts = () => screen.queryAllByRole("article").map((entry) => entry.querySelector("blockquote")?.textContent);
  const shows = (...expected: string[]) => waitFor(() => expect(texts()).toEqual(expected));
  // failOnce refuses the first read of each of the cursors.
  const failOnce = (...cursors: string[]) => {
    const left = new Set(cursors);
    return (cursor: string) => (left.delete(cursor) ? refuse(503, "family_unavailable") : undefined);
  };
  const older = "更早的记录";

  it("offers to read again what could not be read, the first page or an older one", async () => {
    serveTimeline(failOnce("", "二"));
    expect(await screen.findByRole("alert")).toHaveTextContent(unavailable);
    await press(screen, "重新读取时间线");
    await press(screen, older);
    expect(await screen.findByRole("alert")).toHaveTextContent(`更早的记录未能读取。${unavailable}`);
    await shows("一", "二");
    await press(screen, "重新读取更早的记录");
    await shows("一", "二", "三", "四");
    expect(screen.queryByText("还没有记录")).toBeNull();
  });

  it("reads the pages shown again after a save, keeps them when that fails, and does not save again", async () => {
    let failed = false;
    serveTimeline((cursor) => {
      // The third page is still on its way when the entry is saved.
      if (cursor === "四") return new Promise(() => {});
      // The second page starts after 一 once 新 is on the first.
      if (cursor !== "一" || failed) return;
      failed = true;
      return refuse(503, "family_unavailable");
    });
    await press(screen, older);
    await shows("一", "二", "三", "四");
    await press(screen, older);
    await userEvent.type(screen.getByRole("textbox", { name: "写日志" }), "新");
    await press(screen, "保存");
    expect(await screen.findByText("日志已保存")).toBeVisible();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      `时间线未能更新，显示的是上次读取的记录。${unavailable}`,
    );
    await shows("一", "二", "三", "四");
    await press(screen, "重新读取时间线");
    await shows("新", "一", "二", "三");
    expect(writes).toHaveLength(1);
    await press(screen, older);
    await shows("新", "一", "二", "三", "四", "五");
    expect(screen.queryByRole("button", { name: older })).toBeNull();
  });

  it("reads on to the month chosen on the ruler, over a page that had failed", async () => {
    serveTimeline(failOnce("二"));
    await press(screen, older);
    await screen.findByRole("button", { name: "重新读取更早的记录" });
    // Every entry is of a newer month.
    fireEvent.keyDown(screen.getByRole("slider", { name: "按月龄跳转" }), { key: "ArrowDown" });
    await waitFor(() => expect(texts()).toEqual(["一", "二", "三", "四", "五"]));
  });

  it("closes the history and an entry open for editing when access is lost", async () => {
    const page = held();
    serveTimeline(async (cursor) => {
      if (!cursor) return;
      await page.answer;
      return refuse(404, "not_found");
    });
    await press(screen, older);
    await choose(within(screen.getAllByRole("article")[0]), "更多操作", "编辑");
    await dialogOf("编辑日志");
    await page.release();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(texts()).toEqual([]);
    for (const name of ["重新读取时间线", "保存"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "写日志" })).toBeNull();
  });
});

describe("the album", () => {
  const board = { board: "album" } as const;
  // serveAlbum answers each read of the album with the next page: the IDs of
  // its photos and its cursor, or a refusal. It returns the cursors read.
  type Page = [ids: string[], next?: string] | Response;
  function serveAlbum(...pages: Page[]) {
    const cursors: string[] = [];
    serve(
      {},
      http.get("/api/v1/family/babies/{babyId}/album", ({ request, response }) => {
        cursors.push(cursorOf(request));
        const page = pages.shift();
        if (!page) return response(200).json({ photos: [] });
        if (page instanceof Response) return response.untyped(page as never);
        const photo = (assetId: string) => ({ assetId, recordId: `rec_${assetId}`, monthOfLife: 7, video: false });
        return response(200).json({ photos: page[0].map(photo), next: page[1] });
      }),
    );
    return cursors;
  }
  const down = () => refuse(503, "family_unavailable");
  const tiles = () => screen.queryAllByRole("button", { name: "查看这张照片" });
  const shows = (...ids: string[]) =>
    waitFor(() => expect(tiles().map((tile) => tile.querySelector("img")?.src.split("/").at(-2))).toEqual(ids));

  it("says when it could not be read, and that it is empty only after a read that says so", async () => {
    serveAlbum(down());
    openFamily({ intent: board });
    expect(await screen.findByRole("alert")).toHaveTextContent(`无法读取云相册：${unavailable}`);
    expect(screen.queryByText("还没有照片视频")).toBeNull();
    await press(screen, "重试读取云相册");
    expect(await screen.findByRole("heading", { name: "还没有照片视频" })).toBeVisible();
    await press(screen, "上传照片视频");
    await dialogOf("记录照片视频");
  });

  it("reads on at its end, and after a failure only when asked", async () => {
    const cursors = serveAlbum([["a"], "older"], down(), [["a", "b"]]);
    openFamily({ intent: board });
    expect(await screen.findByRole("alert")).toHaveTextContent(`无法读取更多照片：${unavailable}`);
    await shows("a");
    expect(cursors).toEqual(["", "older"]);
    await press(screen, "重试读取更多照片");
    // A photo that moved behind the cursor shows once.
    await shows("a", "b");
    expect(cursors).toEqual(["", "older", "older"]);
  });

  it("reads again from the start after a change, and keeps what it shows when that fails", async () => {
    const cursors = serveAlbum([["a"]], down(), [["b", "a"]]);
    const { ask } = openFamily({ intent: board });
    await shows("a");
    ask({ ...board });
    expect(await screen.findByRole("alert")).toHaveTextContent(`无法读取云相册：${unavailable}`);
    await shows("a");
    await press(screen, "重试读取云相册");
    await shows("b", "a");
    expect(cursors).toEqual(["", "", ""]);
  });

  it.each([
    [403, "not_family_member", "无法读取云相册：加入家庭后才能看到这里", "重试读取云相册", []],
    // The cursor is no longer good: the photos stay.
    [422, "validation_failed", "无法从当前位置继续读取云相册。", "重新读取云相册", ["a"]],
  ])("starts over when more photos are refused with %i", async (status, code, said, button, kept) => {
    const cursors = serveAlbum([["a"], "older"], refuse(status, code), [["b"]]);
    openFamily({ intent: board });
    expect(await screen.findByRole("alert")).toHaveTextContent(said);
    await shows(...kept);
    await press(screen, button);
    await shows("b");
    expect(cursors).toEqual(["", "older", ""]);
  });

  it("keeps the viewer open over photos added behind, and closes it when their order changes", async () => {
    serveAlbum([["a", "b"]], [["a", "b", "c"]], [["c", "a"]]);
    server.use(
      http.get("/api/v1/photos/assets/{assetId}", ({ params, response }) => response(200).json(asset(params.assetId))),
    );
    const { ask } = openFamily({ intent: board });
    await shows("a", "b");
    await userEvent.click(tiles()[1]);
    await dialogOf("2 / 2");
    ask({ ...board });
    await dialogOf("2 / 3");
    ask({ ...board });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await shows("c", "a");
  });
});

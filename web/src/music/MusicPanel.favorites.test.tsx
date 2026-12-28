import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, type RequestHandler } from "msw";
import { expect, it } from "vitest";

import { deferred } from "../test/deferred";
import { musicFavorites } from "../test/handlers/music";
import { http, server } from "../test/server";
import {
  chooseFromMenu,
  drag,
  failure,
  goTo,
  openMusic,
  playerBar,
  playlist,
  press,
  rowOf,
  setupMusicPanel,
  stamp,
  titles,
} from "./testMusicPanel";

const { played } = setupMusicPanel();

const heart = (title: string, name: string) => within(rowOf(title)).getByRole("button", { name });

// openSelection selects all of a playlist that holds the first song twice.
async function openSelection(favorites: string[], ...handlers: RequestHandler[]) {
  await openMusic(
    {
      favorites: favorites.map((trackId) => ({ trackId, addedAt: stamp })),
      playlists: [playlist("playlist:1", "单曲重复", ["file:a1", "file:a1", "file:b1"])],
    },
    ...handlers,
  );
  await goTo("单曲重复");
  fireEvent.keyDown(screen.getByRole("grid", { name: "歌曲" }), { key: "a", ctrlKey: true });
}

it("marks a song with its own button, which Enter does not play, and lists it under 我的收藏", async () => {
  const user = userEvent.setup();
  const { sent, handlers } = musicFavorites();
  await openMusic({}, ...handlers);
  fireEvent.click(rowOf("晴天"));
  heart("晴天", "收藏").focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(sent).toEqual([{ trackId: "file:a1", favorite: true }]));
  expect(played).toEqual([]);
  await goTo("我的收藏");
  expect(await screen.findByRole("heading", { name: "我的收藏" })).toBeVisible();
  expect(titles()).toEqual(["晴天"]);

  fireEvent.doubleClick(rowOf("晴天"));
  await press(playerBar(), "取消收藏");
  await waitFor(() => expect(sent.at(-1)).toEqual({ trackId: "file:a1", favorite: false }));
  expect(await screen.findByText("还没有收藏")).toBeVisible();
});

it("sends the last click on a song after the write under way, without holding up other songs", async () => {
  const saving = deferred();
  const sent: string[] = [];
  await openMusic(
    {},
    http.put("/api/v1/music/favorites/{trackId}", async ({ params, response }) => {
      sent.push(`+${params.trackId}`);
      if (params.trackId === "file:a1") await saving.promise;
      return response(204).empty();
    }),
    http.delete("/api/v1/music/favorites/{trackId}", ({ params, response }) => {
      sent.push(`-${params.trackId}`);
      return response(204).empty();
    }),
  );
  fireEvent.click(heart("晴天", "收藏"));
  await waitFor(() => expect(sent).toEqual(["+file:a1"]));
  fireEvent.click(heart("晴天", "取消收藏"));
  fireEvent.click(heart("以父之名", "收藏"));
  await waitFor(() => expect(sent).toEqual(["+file:a1", "+file:a2"]));
  saving.resolve();
  await waitFor(() => expect(sent).toEqual(["+file:a1", "+file:a2", "-file:a1"]));
  expect(heart("晴天", "收藏")).toBeEnabled();
  expect(heart("以父之名", "取消收藏")).toBeEnabled();
});

it.each([
  {
    before: ["file:a2", "file:offline"],
    entry: "收藏这 3 首",
    sent: ["file:a1", "file:b1"],
    favorite: true,
    after: ["Lantern Light", "晴天", "以父之名"],
  },
  {
    before: ["file:a1", "file:b1", "file:a2"],
    entry: "取消收藏",
    sent: ["file:a1", "file:b1"],
    favorite: false,
    after: ["以父之名"],
  },
])("$entry changes each chosen song once, starting with $before", async ({ before, entry, sent, favorite, after }) => {
  const favorites = musicFavorites();
  await openSelection(before, ...favorites.handlers);
  chooseFromMenu("晴天", entry);
  await waitFor(() => expect(favorites.sent).toEqual(sent.map((trackId) => ({ trackId, favorite }))));
  await goTo("我的收藏");
  expect(titles()).toEqual(after);
});

it("marks the songs dropped on 我的收藏 and leaves those already marked", async () => {
  const { sent, handlers } = musicFavorites();
  await openSelection(["file:b1"], ...handlers);
  drag(rowOf("晴天"), () => screen.getByRole("button", { name: /我的收藏/ }));
  await waitFor(() => expect(sent).toEqual([{ trackId: "file:a1", favorite: true }]));
  expect(screen.getAllByRole("button", { name: "取消收藏" })).toHaveLength(3);
});

it("takes back only the song the NAS refused", async () => {
  await openSelection(
    [],
    http.put("/api/v1/music/favorites/{trackId}", ({ params, response }) =>
      params.trackId === "file:a1" ? failure(404, "not_found") : response(204).empty(),
    ),
  );
  chooseFromMenu("晴天", "收藏这 3 首");
  expect(await screen.findByText("内容已不存在")).toBeVisible();
  expect(heart("晴天", "收藏")).toBeEnabled();
  expect(heart("Lantern Light", "取消收藏")).toBeEnabled();
});

it("locks a song whose answer was lost, drops the clicks waiting for it and reads what the NAS holds", async () => {
  const saving = deferred();
  const sent: string[] = [];
  await openMusic(
    {},
    http.put("/api/v1/music/favorites/{trackId}", async ({ params }) => {
      sent.push(`+${params.trackId}`);
      await saving.promise;
      return HttpResponse.error();
    }),
    http.delete("/api/v1/music/favorites/{trackId}", ({ params, response }) => {
      sent.push(`-${params.trackId}`);
      return response(204).empty();
    }),
  );
  fireEvent.click(heart("晴天", "收藏"));
  fireEvent.click(heart("晴天", "取消收藏"));
  await waitFor(() => expect(sent).toHaveLength(1));
  saving.resolve();
  expect(await screen.findByText("收藏修改未确认，未发送后续修改")).toBeVisible();
  expect(heart("晴天", "收藏")).toBeDisabled();

  server.use(http.get("/api/v1/music/favorites", () => failure(503)));
  fireEvent.click(screen.getByRole("button", { name: "查看收藏状态" }));
  expect(await screen.findByText("暂未读到收藏状态，未确认的歌曲在本窗口仍不能修改。")).toBeVisible();
  server.use(
    http.get("/api/v1/music/favorites", ({ response }) =>
      response(200).json({ items: [{ trackId: "file:a1", addedAt: stamp }] }),
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "查看收藏状态" }));
  expect(await screen.findByText("已读取当前收藏状态，未确认的歌曲在本窗口仍不能修改。")).toBeVisible();
  expect(heart("晴天", "取消收藏")).toBeDisabled();
  chooseFromMenu("晴天", "取消收藏");
  expect(sent).toEqual(["+file:a1"]);
});

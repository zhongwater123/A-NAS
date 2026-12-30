import { screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, type RequestHandler, http as rawHttp } from "msw";
import { expect, it } from "vitest";

import { deferred } from "../test/deferred";
import { http, server } from "../test/server";
import {
  failsOnce,
  failure,
  goTo,
  hear,
  library,
  openMusic,
  press,
  setupMusicPanel,
  stamp,
  titles,
} from "./testMusicPanel";

setupMusicPanel();

// openWithHistory answers from a NAS that has the last song of the library in its history.
async function openWithHistory(...handlers: RequestHandler[]) {
  const nas = { recorded: [] as string[], heard: [library[2].id] };
  await openMusic(
    {},
    ...handlers,
    http.get("/api/v1/music/recent", ({ response }) =>
      response(200).json({ items: nas.heard.map((trackId) => ({ trackId, playedAt: stamp, plays: 1 })) }),
    ),
    http.post("/api/v1/music/plays", async ({ request, response }) => {
      const { trackId } = await request.json();
      nas.recorded.push(trackId);
      nas.heard.unshift(trackId);
      return response(204).empty();
    }),
    http.delete("/api/v1/music/recent", ({ response }) => {
      nas.heard = [];
      return response(204).empty();
    }),
  );
  return nas;
}

async function answerClear(button: string) {
  await press(screen, "清空记录");
  await press(within(await screen.findByRole("dialog", { name: "清空播放记录" })), button);
}

it("records a song once and lists it first", async () => {
  const nas = await openWithHistory();
  await goTo("最近播放");
  await waitFor(() => expect(titles()).toEqual(["Lantern Light"]));
  await goTo("音乐库");
  hear("晴天");
  await goTo("最近播放");
  await waitFor(() => expect(titles()).toEqual(["晴天", "Lantern Light"]));
  expect(nas.recorded).toEqual(["file:a1"]);
});

it("takes a play that was not recorded off the list, without a word", async () => {
  let tries = 0;
  await openWithHistory(
    rawHttp.post("*/api/v1/music/plays", () => {
      tries++;
      return HttpResponse.error();
    }),
  );
  hear("晴天");
  await goTo("最近播放");
  await waitFor(() => expect(titles()).toEqual(["Lantern Light"]));
  expect(tries).toBe(1);
  expect(screen.queryByText(/没有收到 NAS 的答复/)).toBeNull();
});

it("clears the history only after a yes, and keeps it when the NAS refuses", async () => {
  const nas = await openWithHistory();
  await goTo("最近播放");
  await answerClear("取消");
  expect(nas.heard).toHaveLength(1);
  server.use(rawHttp.delete("*/api/v1/music/recent", () => failure(403, "not_allowed_for_vnas"), { once: true }));
  await answerClear("清空");
  expect(await screen.findByText("没有允许 VNAS 这一步，什么都没有改")).toBeVisible();
  expect(titles()).toEqual(["Lantern Light"]);
  await answerClear("清空");
  expect(await screen.findByText("还没有播放记录")).toBeVisible();
  expect(nas.heard).toEqual([]);
});

it("offers to read the history again when neither the clear nor the read after it was answered", async () => {
  const nas = await openWithHistory();
  await goTo("最近播放");
  server.use(
    failsOnce("recent"),
    rawHttp.delete("*/api/v1/music/recent", () => {
      nas.heard = [];
      return HttpResponse.error();
    }),
  );
  await answerClear("清空");
  expect(await screen.findByText("没有收到 NAS 的答复，列表也没有更新")).toBeVisible();
  expect(titles()).toEqual(["Lantern Light"]);
  await press(screen, "重新读取");
  expect(await screen.findByText("还没有播放记录")).toBeVisible();
  expect(screen.getByText("没有收到 NAS 的答复，请核对列表")).toBeVisible();
});

it("reads the history again only once a play under way is recorded", async () => {
  const recording = deferred();
  const nas = await openWithHistory(
    rawHttp.post("*/api/v1/music/plays", async () => {
      await recording.promise;
      nas.heard.unshift("file:a1");
      return new Response(null, { status: 204 });
    }),
    rawHttp.delete("*/api/v1/music/recent", () => HttpResponse.error()),
  );
  hear("晴天");
  await goTo("最近播放");
  await waitFor(() => expect(titles()).toEqual(["晴天", "Lantern Light"]));
  await answerClear("清空");
  await waitFor(() => expect(screen.getByRole("button", { name: "清空记录" })).toBeDisabled());
  recording.resolve();
  expect(await screen.findByText("没有收到 NAS 的答复，请核对列表")).toBeVisible();
  expect(titles()).toEqual(["晴天", "Lantern Light"]);
});

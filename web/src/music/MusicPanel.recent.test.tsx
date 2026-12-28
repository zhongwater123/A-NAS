import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { type RequestHandler, http as rawHttp } from "msw";
import { expect, it } from "vitest";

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

it.each([
  { when: "has been read", handlers: [] },
  { when: "could not be read yet", handlers: [failsOnce("recent")] },
])("records a song once and lists it first when the history $when", async ({ handlers }) => {
  const nas = await openWithHistory(...handlers);
  await goTo("最近播放");
  if (handlers.length) await screen.findByRole("button", { name: "重试读取播放记录" });
  else await waitFor(() => expect(titles()).toEqual(["Lantern Light"]));
  await goTo("音乐库");
  hear("晴天");
  await goTo("最近播放");
  await waitFor(() => expect(titles()).toEqual(["晴天", "Lantern Light"]));
  expect(nas.recorded).toEqual(["file:a1"]);
});

it("clears the history only after a yes, and keeps it when the NAS refuses", async () => {
  const nas = await openWithHistory();
  await goTo("最近播放");
  await answerClear("取消");
  expect(nas.heard).toHaveLength(1);
  server.use(rawHttp.delete("*/api/v1/music/recent", () => failure(503), { once: true }));
  await answerClear("清空");
  expect(await screen.findByText("服务暂时不可用，请稍后重试")).toBeVisible();
  expect(titles()).toEqual(["Lantern Light"]);
  await answerClear("清空");
  expect(await screen.findByText("还没有播放记录")).toBeVisible();
  expect(screen.queryByText("未收到清空确认，正在读取最新播放记录。")).toBeNull();
  expect(nas.heard).toEqual([]);
});

it.each([
  { status: 204, says: "清空请求已完成，但未能读取最新播放记录。" },
  { status: 202, says: "清空结果未确认，也未能读取最新播放记录。" },
])("reads the history again on request when a clear was answered $status but not the read after it", async (row) => {
  await openWithHistory(
    rawHttp.delete("*/api/v1/music/recent", () => {
      server.use(failsOnce("recent"));
      return new Response(null, { status: row.status });
    }),
  );
  await goTo("最近播放");
  await answerClear("清空");
  expect(await screen.findByText(row.says)).toBeVisible();
  expect(screen.queryByRole("button", { name: "清空记录" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "清空记录" })).toBeEnabled());
  expect(titles()).toEqual(["Lantern Light"]);
});

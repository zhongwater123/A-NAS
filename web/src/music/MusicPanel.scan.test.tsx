import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { deferred } from "../test/deferred";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { failsOnce, library, openMusic, playerBar, press, rowOf, setupMusicPanel } from "./testMusicPanel";

const { played } = setupMusicPanel();

const card = () => within(screen.getByRole("status", { name: "音乐库状态" }));

// countsScans answers each scan with reply, or as finished at once.
function countsScans(reply: (scan: number) => Response | void | Promise<void> = () => undefined) {
  const scans = { asked: 0 };
  const handler = http.post("/api/v1/music/library/scan", async ({ response }) => {
    const answer = await reply(++scans.asked);
    return answer ?? response(202).json(musicStatus(library.length));
  });
  return { scans, handler };
}

it("offers to load a library again that could not be read, and scans only then", async () => {
  const { scans, handler } = countsScans();
  server.use(...musicHandlers({ tracks: library }));
  server.use(failsOnce("tracks"), handler);
  render(<MusicPanel userId="user:u1" />);
  expect(await screen.findByRole("heading", { name: "音乐库暂时打不开" })).toBeVisible();
  expect(scans.asked).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "重新载入" }));
  expect(await screen.findByText("晴天")).toBeVisible();
  expect(screen.queryByRole("heading", { name: "音乐库暂时打不开" })).toBeNull();
  await waitFor(() => expect(scans.asked).toBe(1));
});

it("asks for one scan at a time and plays songs meanwhile", async () => {
  const answered = deferred();
  const { scans, handler } = countsScans((scan) => (scan === 1 ? answered.promise : undefined));
  await openMusic({}, handler);
  expect(await card().findByText("正在请求扫描")).toBeVisible();
  expect(card().getByRole("button", { name: "重新扫描音乐库" })).toBeDisabled();
  fireEvent.doubleClick(rowOf("晴天"));
  expect(played).toEqual([expect.stringContaining("file%3Aa1/stream")]);
  answered.resolve();
  expect(await card().findByText("音乐库已是最新")).toBeVisible();
  await press(card(), "重新扫描音乐库");
  await waitFor(() => expect(scans.asked).toBe(2));
});

it("reads the status after a scan request without an answer until it has one, and restores the queue only then", async () => {
  const song = library[1];
  window.localStorage.setItem(
    "a-nas.music.user:u1.player",
    JSON.stringify({ queue: ["file:gone", song.id], index: 0, position: 63 }),
  );
  const { scans, handler } = countsScans(() => HttpResponse.error());
  const finished = musicStatus(library.length, {
    scan: { state: "idle", done: 3, total: 3, finishedAt: "2026-12-20T00:00:01Z" },
  });
  await openMusic(
    {},
    failsOnce("library"),
    http.get("/api/v1/music/library", ({ response }) => response(200).json(finished)),
    handler,
  );
  expect(await screen.findByText("没有收到 NAS 的答复，列表也没有更新")).toBeVisible();
  expect(card().getByText("暂未读到扫描状态")).toBeVisible();
  expect(card().getByRole("button", { name: "重新扫描音乐库" })).toBeEnabled();
  expect(playerBar().queryByText(song.title)).toBeNull();
  expect(await card().findByText("音乐库已是最新", {}, { timeout: 3000 })).toBeVisible();
  expect(await playerBar().findByText(song.title)).toBeVisible();
  expect(scans.asked).toBe(1);

  server.use(failsOnce("library"));
  await press(card(), "重新扫描音乐库");
  expect(await card().findByText("暂未读到扫描状态")).toBeVisible();
});

it("adds songs as the scan finds them, keeps the saved queue, and says when the last ones are still missing", async () => {
  const [first, second, third] = library;
  window.localStorage.setItem(
    "a-nas.music.user:u1.player",
    JSON.stringify({ queue: [first.id, second.id], index: 0, position: 63 }),
  );
  const scanning = (done: number) =>
    musicStatus(1, { version: done, scan: { state: "scanning", phase: "reading", done, total: 6 } });
  let found = { version: 1, items: [second] };
  let status = scanning(2);
  await openMusic(
    { tracks: [second] },
    http.get("/api/v1/music/tracks", ({ response }) => response(200).json(found)),
    http.post("/api/v1/music/library/scan", ({ response }) => {
      found = { version: 2, items: [second, third] };
      return response(202).json(scanning(1));
    }),
    http.get("/api/v1/music/library", ({ response }) => response(200).json(status)),
  );
  expect(await card().findByText("2 / 6")).toBeVisible();
  expect(card().getByText("正在读取歌曲信息")).toBeVisible();
  expect(await screen.findByText(third.title)).toBeVisible();

  found = { version: 3, items: library };
  server.use(failsOnce("tracks"));
  status = musicStatus(3, {
    version: 3,
    scan: { state: "idle", done: 6, total: 6, finishedAt: "2026-12-20T00:00:01Z" },
  });
  expect(await card().findByText("扫描已完成，暂未读取到最新歌曲", {}, { timeout: 3000 })).toBeVisible();
  expect(rowOf(third.title)).toBeVisible();
  await press(card(), "重试读取歌曲");
  expect(await card().findByText("音乐库已是最新")).toBeVisible();
  expect(playerBar().getByText(first.title)).toBeVisible();
  expect(playerBar().getByText("1:03")).toBeVisible();
  expect(playerBar().getByRole("button", { name: "播放队列" })).toHaveTextContent("2");
});

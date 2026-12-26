import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();

it.each([206, 200])("rejects an incomplete initial catalog without starting a scan (%s)", async (status) => {
  const id = "user:catalog";
  localStorage.clear();
  setSession(session({ id, username: "catalog", role: "member" }, { csrfToken: "fixture" }));
  const a = track("a", { title: "Complete registry song A" });
  const b = track("b", { title: "Complete registry song B" });
  let reads = 0;
  let scans = 0;
  server.use(...musicHandlers({ tracks: [a, b] }));
  server.use(
    http.get("*/api/v1/music/tracks", () =>
      ++reads === 1
        ? HttpResponse.json({ version: 1, items: status === 200 ? [null] : [a] }, { status })
        : HttpResponse.json({ version: 1, items: [a, b] }),
    ),
    http.post("*/api/v1/music/library/scan", () => {
      scans++;
      return HttpResponse.json(musicStatus(2), { status: 202 });
    }),
  );
  render(<MusicPanel userId={id} />);
  const observed = await Promise.race([
    screen.findByText("音乐库暂时打不开").then(() => "rejected"),
    screen.findByText(a.title).then(() => "accepted"),
  ]);
  expect(observed).toBe("rejected");
  expect(scans).toBe(0);
  expect(screen.queryByText(a.title)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "重新载入" }));
  expect(await screen.findByText(b.title)).toBeInTheDocument();
  await waitFor(() => expect(scans).toBe(1));
  expect(reads).toBe(2);
});

it("keeps the old catalog after a partial response to a finished scan, and only rereads explicitly", async () => {
  const id = "user:partialScan";
  localStorage.clear();
  setSession(session({ id, username: "partial", role: "member" }, { csrfToken: "fixture" }));
  const a = track("file:partial-a", { title: "Original Alpha" });
  const b = track("file:partial-b", { title: "Original Beta" });
  const c = track("file:partial-c", { title: "Verified Gamma" });
  const { promise: scanHeld, resolve: releaseScan } = deferred();
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  let reads = 0;
  let scans = 0;
  server.use(...musicHandlers({ tracks: [a, b] }));
  server.use(
    http.get("*/api/v1/music/tracks", () => {
      ++reads;
      if (reads === 1) return HttpResponse.json({ version: 1, items: [a, b] });
      if (reads === 2) return HttpResponse.json({ version: 2, items: [a] }, { status: 206 });
      return HttpResponse.json({ version: 2, items: [a, b, c] });
    }),
    http.post("*/api/v1/music/library/scan", async () => {
      ++scans;
      await scanHeld;
      return HttpResponse.json(musicStatus(3, { version: 2 }), { status: 202 });
    }),
    http.get("*/api/v1/music/library", () => HttpResponse.json(musicStatus(3, { version: 2 }))),
  );
  render(<MusicPanel userId={id} />);
  try {
    fireEvent.doubleClick(await screen.findByText(b.title));
    await waitFor(() => expect(play).toHaveBeenCalledOnce());
    releaseScan();
    await waitFor(() => expect(reads).toBe(2));
    const status = screen.getByRole("status", { name: "音乐库状态" });
    const outcome = await Promise.race([
      within(status)
        .findByText("扫描已完成，暂未读取到最新歌曲")
        .then(() => "retry"),
      within(status)
        .findByText("音乐库已是最新")
        .then(() => "false success"),
    ]);
    expect(outcome).toBe("retry");
    expect(screen.getAllByText(b.title)).toHaveLength(2);
    expect(within(screen.getByRole("contentinfo", { name: "播放控制" })).getByText(b.title)).toBeInTheDocument();
    expect(scans).toBe(1);
    fireEvent.click(within(status).getByRole("button", { name: "重试读取歌曲" }));
    expect(await screen.findByText(c.title)).toBeInTheDocument();
    expect(screen.getAllByText(b.title)).toHaveLength(2);
    expect(within(status).getByText("音乐库已是最新")).toBeInTheDocument();
    expect(reads).toBe(3);
    expect(scans).toBe(1);
    expect(play).toHaveBeenCalledOnce();
  } finally {
    releaseScan();
    play.mockRestore();
  }
});

it.each([206, 200])("rejects incomplete recent history on opening and retries only that read (%s)", async (status) => {
  const id = "user:recent-opening";
  localStorage.clear();
  setSession(session({ id, username: "recent", role: "member" }, { csrfToken: "fixture" }));
  const song = track("history-song", { title: "Verified history song" });
  const item = { trackId: song.id, playedAt: "2026-12-18T05:00:00Z", plays: 1 };
  let reads = 0;
  let deletes = 0;
  let scans = 0;
  server.use(...musicHandlers({ tracks: [song] }));
  server.use(
    http.get("*/api/v1/music/recent", () => {
      reads++;
      return reads === 1
        ? HttpResponse.json({ items: status === 200 ? [null] : [] }, { status })
        : HttpResponse.json({ items: [item] });
    }),
    http.delete("*/api/v1/music/recent", () => {
      deletes++;
      return new HttpResponse(null, { status: 204 });
    }),
    http.post("*/api/v1/music/library/scan", () => {
      scans++;
      return HttpResponse.json(musicStatus(1), { status: 202 });
    }),
  );
  render(<MusicPanel userId={id} />);
  expect(await screen.findByText(song.title)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
  expect(await screen.findByRole("button", { name: /重试读取/ })).toBeEnabled();
  expect(screen.queryByText("还没有播放记录")).not.toBeInTheDocument();
  expect(screen.queryByText("清空记录")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /重试读取/ }));
  expect(await screen.findByText(song.title)).toBeVisible();
  expect([reads, deletes, scans]).toEqual([2, 0, 1]);
});

it.each([206, 200])("holds unknown clear after incomplete history read (%s)", async (invalidStatus) => {
  const id = "user:recent-clear";
  localStorage.clear();
  setSession(session({ id, username: "recent", role: "member" }, { csrfToken: "fixture" }));
  const song = track("history-retained", { title: "Retained history song" });
  const item = { trackId: song.id, playedAt: "2026-12-18T05:00:00Z", plays: 1 };
  let reads = 0;
  let deletes = 0;
  let scans = 0;
  server.use(...musicHandlers({ tracks: [song] }));
  server.use(
    http.get("*/api/v1/music/recent", () => {
      reads++;
      if (reads === 2)
        return invalidStatus === 206 ? HttpResponse.json({ items: [] }, { status: 206 }) : HttpResponse.json({});
      return HttpResponse.json({ items: [item] });
    }),
    http.delete("*/api/v1/music/recent", () => {
      deletes++;
      return new HttpResponse(null, { status: 202 });
    }),
    http.post("*/api/v1/music/library/scan", () => {
      scans++;
      return HttpResponse.json(musicStatus(1), { status: 202 });
    }),
  );
  render(<MusicPanel userId={id} />);
  await screen.findByText(song.title);
  fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
  fireEvent.click(await screen.findByRole("button", { name: "清空记录" }));
  fireEvent.click(await screen.findByRole("button", { name: "清空" }));
  const retry = await screen.findByRole("button", { name: "重新读取" });
  expect(screen.getByText(song.title)).toBeVisible();
  expect(screen.queryByText("还没有播放记录")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "清空记录" })).not.toBeInTheDocument();
  expect([reads, deletes, scans]).toEqual([2, 1, 1]);
  fireEvent.click(retry);
  await waitFor(() => expect(screen.getByRole("button", { name: "清空记录" })).toBeEnabled());
  expect(screen.getByText(song.title)).toBeVisible();
  expect([reads, deletes, scans]).toEqual([3, 1, 1]);
});

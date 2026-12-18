import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();

it.each([
  { endpoint: "favorites", navigation: "我的收藏", label: "收藏" },
  { endpoint: "recent", navigation: "最近播放", label: "播放记录" },
])("offers $label retry even when the verified catalog is empty", async ({ endpoint, navigation, label }) => {
  const id = "user:emptyCatalog";
  let reads = 0;
  let scans = 0;
  localStorage.clear();
  setSession(session({ id, username: "empty", role: "member" }, { csrfToken: "fixture" }));
  server.use(...musicHandlers({ tracks: [] }));
  server.use(
    http.get("*/api/v1/music/" + endpoint, () =>
      ++reads === 1
        ? HttpResponse.json({ message: "fixture unavailable" }, { status: 503 })
        : HttpResponse.json({ items: [] }),
    ),
    http.post("*/api/v1/music/library/scan", () => {
      scans++;
      return HttpResponse.json({ version: 1, tracks: 0, scan: { state: "idle", done: 0, total: 0 } }, { status: 202 });
    }),
  );
  render(<MusicPanel userId={id} />);
  await waitFor(() => expect(scans).toBe(1));
  fireEvent.click(screen.getByRole("button", { name: navigation }));
  const retry = await screen.findByRole("button", { name: "重试读取" + label });
  fireEvent.click(retry);
  await waitFor(() => expect(retry).not.toBeInTheDocument());
  expect(reads).toBe(2);
  expect(scans).toBe(1);
});

it("reconciles one confirmed play after barring a manual retry while its POST is held", async () => {
  const id = "user:recentRetry";
  localStorage.clear();
  setSession(session({ id, username: "race", role: "member" }, { csrfToken: "fixture" }));
  const song = track("retry-song", { title: "Recorded while retry reads", durationMs: 200_000 });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  let reads = 0;
  let plays = 0;
  let release!: () => void;
  const receipt = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(...musicHandlers({ tracks: [song] }));
  server.use(
    http.get("*/api/v1/music/recent", () => {
      if (++reads === 1) return HttpResponse.json({ message: "fixture unavailable" }, { status: 503 });
      return HttpResponse.json({ items: [{ trackId: song.id, playedAt: "2026-12-18T05:00:00Z", plays }] });
    }),
    http.post("*/api/v1/music/plays", async () => {
      plays++;
      await receipt;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  try {
    render(<MusicPanel userId={id} />);
    fireEvent.doubleClick(await screen.findByText(song.title));
    await waitFor(() => expect(play).toHaveBeenCalledOnce());
    const audio = play.mock.contexts[0] as HTMLMediaElement;
    fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
    const retry = await screen.findByRole("button", { name: "重试读取播放记录" });
    act(() => {
      for (let seconds = 1; seconds <= 10; seconds++) {
        audio.currentTime = seconds;
        fireEvent.timeUpdate(audio);
      }
    });
    await waitFor(() => expect(plays).toBe(1));
    fireEvent.click(retry);
    expect(screen.getByText("正在读取播放记录…")).toBeInTheDocument();
    expect(reads).toBe(1);
    release();
    await waitFor(() => expect(screen.getAllByText(song.title)).toHaveLength(2));
    expect(reads).toBe(2);
    expect(plays).toBe(1);
  } finally {
    release();
    play.mockRestore();
  }
});

it("blocks media-session admissions through a rejected catalog and explicit retry", async () => {
  const id = "user:sourceVersion";
  localStorage.clear();
  setSession(session({ id, username: "source", role: "member" }, { csrfToken: "fixture" }));
  const tracks = [track("file:oldA", { title: "Old Alpha" }), track("file:oldB", { title: "Old Beta" })];
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const assigned = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
  const paused = vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  const mediaActions = new Map<string, (detail?: unknown) => void>();
  const priorMediaSession = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
  Object.defineProperty(navigator, "mediaSession", {
    configurable: true,
    value: {
      setActionHandler: (key: string, callback: (detail?: unknown) => void) => mediaActions.set(key, callback),
      setPositionState: () => undefined,
    },
  });
  let scans = 0;
  let reads = 0;
  let release!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  server.use(...musicHandlers({ tracks }));
  server.use(
    http.get("*/api/v1/music/tracks", async () => {
      if (++reads === 1) return HttpResponse.json({ version: 1, items: tracks });
      if (reads === 2) return HttpResponse.json({ message: "fixture" }, { status: 503 });
      await held;
      return HttpResponse.json({ version: 2, items: [track("file:new", { title: "Verified new" })] });
    }),
    http.post("*/api/v1/music/library/scan", () =>
      HttpResponse.json({ version: ++scans, tracks: 2, scan: { state: "idle", done: 0, total: 0 } }, { status: 202 }),
    ),
    http.put("*/api/v1/music/sources", () => HttpResponse.json({ custom: false, items: [] })),
  );
  try {
    render(<MusicPanel userId={id} />);
    fireEvent.doubleClick(await screen.findByText("Old Alpha"));
    await waitFor(() => expect(assigned).toHaveBeenCalled());
    expect(assigned.mock.calls.some(([url]) => url.includes("oldA"))).toBe(true);
    const audio = play.mock.contexts[0] as HTMLMediaElement;
    fireEvent.play(audio);
    fireEvent.click(screen.getByRole("button", { name: "音乐文件夹" }));
    const dialog = within(await screen.findByRole("dialog", { name: "音乐文件夹" }));
    fireEvent.click(dialog.getByRole("button", { name: "保存并重新整理" }));
    await screen.findByText("已保存音乐文件夹，暂未读取到新列表");
    expect(reads).toBe(2);
    expect(pause).not.toHaveBeenCalled();
    assigned.mockClear();
    const next = screen.getByRole("button", { name: "下一首" });
    fireEvent.click(next);
    fireEvent.keyDown(next, { key: "ArrowRight", ctrlKey: true });
    fireEvent.click(screen.getByRole("button", { name: "播放队列" }));
    fireEvent.click(screen.getByRole("button", { name: "播放 Old Beta" }));
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    expect(pause).toHaveBeenCalledOnce();
    paused.mockReturnValue(true);
    fireEvent.pause(audio);
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    expect(Array.from(mediaActions.keys())).toEqual(
      expect.arrayContaining(["play", "seekto", "nexttrack", "previoustrack"]),
    );
    act(() => {
      mediaActions.get("play")?.();
      mediaActions.get("seekto")?.({ seekTime: 5 });
      mediaActions.get("nexttrack")?.();
      mediaActions.get("previoustrack")?.();
    });
    fireEvent.ended(audio);
    expect(assigned.mock.calls).toHaveLength(0);
    expect(play).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "重试读取歌曲" }));
    await waitFor(() => expect(reads).toBe(3));
    act(() => mediaActions.get("nexttrack")?.());
    expect(assigned).not.toHaveBeenCalled();
    release();
    fireEvent.doubleClick(await screen.findByText("Verified new"));
    expect(assigned.mock.calls.some(([url]) => url.includes("file%3Anew") || url.includes("file:new"))).toBe(true);
  } finally {
    release();
    assigned.mockRestore();
    pause.mockRestore();
    paused.mockRestore();
    play.mockRestore();
    if (priorMediaSession) Object.defineProperty(navigator, "mediaSession", priorMediaSession);
    else Reflect.deleteProperty(navigator, "mediaSession");
  }
});

it("coalesces two early recording receipts into one fresh read", async () => {
  const id = "user:twoEarly";
  localStorage.clear();
  setSession(session({ id, username: "two", role: "member" }, { csrfToken: "fixture" }));
  const tracks = [track("file:first", { title: "Early Alpha" }), track("file:second", { title: "Early Beta" })];
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  let reads = 0;
  const receipts: Array<() => void> = [];
  const posted: string[] = [];
  let release!: () => void;
  const initial = new Promise<void>((done) => {
    release = done;
  });
  server.use(...musicHandlers({ tracks }));
  server.use(
    http.get("*/api/v1/music/recent", async () => {
      if (++reads === 1) {
        await initial;
        return HttpResponse.json({ items: [] });
      }
      return HttpResponse.json({
        items: posted.map((trackId) => ({ trackId, playedAt: "2026-12-18T05:00:00Z", plays: 1 })),
      });
    }),
    http.post("*/api/v1/music/plays", async ({ request }) => {
      const { trackId } = (await request.json()) as { trackId: string };
      posted.push(trackId);
      await new Promise<void>((done) => {
        receipts.push(done);
      });
      return new HttpResponse(null, { status: 204 });
    }),
  );
  try {
    render(<MusicPanel userId={id} />);
    for (const [index, title] of ["Early Alpha", "Early Beta"].entries()) {
      fireEvent.doubleClick(await screen.findByText(title));
      await waitFor(() => expect(play).toHaveBeenCalledTimes(index + 1));
      const audio = play.mock.contexts[index] as HTMLMediaElement;
      act(() => {
        for (let seconds = 1; seconds <= 10; seconds++) {
          audio.currentTime = seconds;
          fireEvent.timeUpdate(audio);
        }
      });
      await waitFor(() => expect(receipts).toHaveLength(index + 1));
    }
    fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
    release();
    receipts[0]();
    expect(screen.getByText("正在读取播放记录…")).toBeInTheDocument();
    expect(reads).toBe(1);
    receipts[1]();
    expect(await screen.findByText("Early Alpha")).toBeInTheDocument();
    expect(reads).toBe(2);
    expect(posted).toEqual(["file:first", "file:second"]);
  } finally {
    release();
    for (const resolve of receipts) resolve();
    play.mockRestore();
  }
});

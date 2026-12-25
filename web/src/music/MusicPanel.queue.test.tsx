import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { deferred } from "../test/deferred";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import styles from "./music.module.css";
import { library, rowOf, setupMusicPanel } from "./testMusicPanel";
import { track } from "./testTracks";

const { played } = setupMusicPanel();

describe("MusicPanel", () => {
  it.each([
    "restore",
    "replace",
    "skip",
    "settled-missing",
    "playing-omitted",
    "resume-omitted",
    "settled-empty",
    "release-late",
  ] as const)("handles a saved queue while a scan temporarily omits a track (%s)", async (action) => {
    const a = action === "release-late" ? { ...library[0], transcode: true } : library[0];
    const b = action === "playing-omitted" ? { ...library[1], transcode: true } : library[1];
    const mediaHandlers = new Map<MediaSessionAction, MediaSessionActionHandler>();
    const timers = action === "release-late" ? vi.spyOn(window, "setTimeout") : undefined;
    const latestRelease = () => timers?.mock.calls.findLast(([, delay]) => delay === 30_000)?.[0];
    let earlyRelease: (() => void) | undefined;
    if (action === "playing-omitted") {
      const previous = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
      Object.defineProperty(navigator, "mediaSession", {
        configurable: true,
        value: {
          setActionHandler: (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
            if (handler) mediaHandlers.set(action, handler);
            else mediaHandlers.delete(action);
          },
        },
      });
      onTestFinished(() => {
        if (previous) Object.defineProperty(navigator, "mediaSession", previous);
        else Reflect.deleteProperty(navigator, "mediaSession");
      });
    }
    const key = "a-nas.music.user:u1.player";
    const saved = {
      queue: [a.id, b.id, a.id],
      index: action === "skip" || action === "playing-omitted" || action === "resume-omitted" ? 1 : 2,
      position: 63,
      shuffle: false,
      repeat: "off",
      volume: 0.8,
      muted: false,
    };
    localStorage.setItem(key, JSON.stringify(saved));
    const src = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
    let tracksReads = 0;
    const { promise: finalCatalog, resolve: release } = deferred();
    server.use(...musicHandlers({ tracks: [b] }));
    server.use(
      http.get("/api/v1/music/tracks", async ({ response }) => {
        if (++tracksReads === 1) return response(200).json({ version: 2, items: [b] });
        await finalCatalog;
        const items =
          action === "settled-missing"
            ? [b]
            : action === "playing-omitted" || action === "resume-omitted"
              ? [a]
              : action === "settled-empty"
                ? []
                : [a, b];
        return response(200).json({ version: 3, items });
      }),
      http.post("/api/v1/music/library/scan", ({ response }) =>
        response(202).json(
          musicStatus(1, {
            version: 2,
            scan: { state: "scanning", done: 0, total: 1, startedAt: "2026-12-20T00:00:00Z" },
          }),
        ),
      ),
      http.get("/api/v1/music/library", ({ response }) =>
        response(200).json(
          musicStatus(2, {
            version: 3,
            scan: { state: "idle", done: 1, total: 1, finishedAt: "2026-12-20T00:00:01Z" },
          }),
        ),
      ),
    );
    render(<MusicPanel userId="user:u1" />);
    try {
      await waitFor(() => expect(tracksReads).toBe(2));
      expect(rowOf(b.title)).toBeInTheDocument();
      expect.soft(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject(saved);
      expect.soft(src.mock.calls.flat()).not.toContain("/api/v1/music/tracks/file%3Aa1/stream");
      expect.soft(played).toEqual([]);
      if (action === "release-late") {
        earlyRelease = latestRelease();
        act(() => earlyRelease?.());
      }
      if (action === "replace") {
        fireEvent.doubleClick(rowOf(b.title));
        await waitFor(() => expect(played.at(-1)).toContain("/api/v1/music/tracks/file%3Aa2/stream"));
      } else if (action === "skip" || action === "playing-omitted" || action === "resume-omitted") {
        const playback = screen.getByRole("contentinfo", { name: "播放控制" });
        await waitFor(() => expect(within(playback).getByText(b.title)).toBeInTheDocument());
        fireEvent.click(within(playback).getByRole("button", { name: "播放" }));
        await waitFor(() => expect(played.at(-1)).toContain("/api/v1/music/tracks/file%3Aa2/stream"));
        if (action === "skip") {
          const audio = src.mock.contexts.at(-1);
          expect(audio).toBeInstanceOf(HTMLAudioElement);
          fireEvent.click(within(playback).getByRole("button", { name: "下一首" }));
          await waitFor(() => expect(audio).not.toHaveAttribute("src"));
          expect(within(playback).getByRole("button", { name: "播放" })).toBeDisabled();
          expect(src.mock.calls.flat()).not.toContain("/api/v1/music/tracks/file%3Aa1/stream");
        }
      }
    } finally {
      release();
    }
    const playback = screen.getByRole("contentinfo", { name: "播放控制" });
    if (action === "settled-empty") {
      await waitFor(() => expect(screen.queryByText(b.title)).not.toBeInTheDocument());
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({ queue: [], index: -1, position: 0 });
      expect(played).toEqual([]);
      return;
    }
    if (action === "resume-omitted") {
      await waitFor(() => expect(rowOf(a.title)).toBeInTheDocument());
      expect(played).toHaveLength(1);
      const audio = src.mock.contexts.at(-1);
      if (!(audio instanceof HTMLAudioElement)) throw new Error("The retained audio element was not loaded");
      const paused = vi.spyOn(audio, "paused", "get").mockReturnValue(false);
      fireEvent.play(audio);
      fireEvent.click(within(playback).getByRole("button", { name: "暂停" }));
      paused.mockReturnValue(true);
      fireEvent.pause(audio);
      const playButton = within(playback).getByRole("button", { name: "播放" });
      expect(playButton).toBeEnabled();
      expect(played).toHaveLength(1);
      const sourceWrites = src.mock.calls.length;
      fireEvent.click(playButton);
      expect(played).toHaveLength(2);
      expect(played.at(-1)).toContain("/api/v1/music/tracks/file%3Aa2/stream");
      expect(src.mock.calls).toHaveLength(sourceWrites);
      return;
    }
    if (action === "playing-omitted") {
      await waitFor(() => expect(rowOf(a.title)).toBeInTheDocument());
      expect(played).toHaveLength(1);
      expect(src.mock.calls.flat()).not.toContain("/api/v1/music/tracks/file%3Aa1/stream");
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({ queue: saved.queue, index: 1 });
      const seek = mediaHandlers.get("seekto");
      expect(seek).toBeDefined();
      act(() => seek?.({ action: "seekto", seekTime: 70 }));
      expect(src.mock.calls.at(-1)?.[0]).toContain("/api/v1/music/tracks/file%3Aa2/stream?start=70");
      return;
    }
    if (action === "release-late") {
      await waitFor(() => expect(within(playback).getByText(a.title)).toBeInTheDocument());
      const audio = src.mock.contexts.at(-1);
      expect(audio).toHaveAttribute("src", "/api/v1/music/tracks/file%3Aa1/stream?start=63.000");
      const afterLoad = latestRelease();
      expect(afterLoad).toBeDefined();
      expect(afterLoad).not.toBe(earlyRelease);
      act(() => afterLoad?.());
      expect(audio).not.toHaveAttribute("src");
      expect(played).toEqual([]);
      fireEvent.click(within(playback).getByRole("button", { name: "播放" }));
      expect(played.at(-1)).toContain("/api/v1/music/tracks/file%3Aa1/stream?start=63");
      return;
    }
    if (action === "settled-missing") {
      await waitFor(() => expect(within(playback).getByText(b.title)).toBeInTheDocument());
      expect(within(playback).getByRole("slider", { name: "播放进度" })).toHaveAttribute("aria-valuenow", "0");
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({
        queue: [b.id],
        index: 0,
        position: 0,
      });
      expect(played).toEqual([]);
      return;
    }
    await waitFor(() => expect(rowOf(a.title)).toBeInTheDocument());
    if (action === "replace") {
      expect(within(playback).getByText(b.title)).toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({
        queue: [b.id],
        index: 0,
        position: 0,
      });
      expect(played).toHaveLength(1);
      expect(src.mock.calls.flat()).not.toContain("/api/v1/music/tracks/file%3Aa1/stream");
    } else if (action === "skip") {
      expect(within(playback).getByText(a.title)).toBeInTheDocument();
      expect(within(playback).getByRole("slider", { name: "播放进度" })).toHaveAttribute("aria-valuenow", "0");
      expect(played).toHaveLength(1);
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({ queue: saved.queue, index: 2 });
    } else {
      expect.soft(within(playback).queryByText(a.title)).toBeInTheDocument();
      expect.soft(within(playback).getByRole("slider", { name: "播放进度" })).toHaveAttribute("aria-valuenow", "63");
      expect.soft(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject(saved);
      expect(played).toEqual([]);
    }
  });

  it("ignores a queue drop when the dragged song started playing meanwhile", async () => {
    const [a, b, c] = library;
    const key = "a-nas.music.user:u1.player";
    const d = track("file:drag-tail", { title: "另一首待播歌曲" });
    const queue = [a.id, b.id, c.id, c.id, d.id];
    localStorage.setItem(key, JSON.stringify({ queue, index: 0, shuffle: false, repeat: "off", position: 0 }));
    server.use(
      ...musicHandlers({ tracks: [...library, d] }),
      http.post("/api/v1/music/plays", () => new HttpResponse(null, { status: 204 })),
    );
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    const player = screen.getByRole("contentinfo", { name: "播放控制" });
    expect(await within(player).findByText(a.title)).toBeTruthy();
    await user.click(within(player).getByRole("button", { name: "播放队列" }));
    const panel = await screen.findByRole("complementary", { name: "播放队列" });
    const upcoming = within(panel)
      .getByRole("button", { name: `播放 ${b.title}` })
      .closest("[draggable]")!;
    const drag = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: "",
      get types() {
        return [...drag.keys()];
      },
      getData: (type: string) => drag.get(type) ?? "",
      setData: (type: string, value: string) => drag.set(type, value),
    };
    await user.click(within(player).getByRole("button", { name: /^播放$/ }));
    fireEvent.dragStart(upcoming, { dataTransfer });
    expect(drag.size).toBe(1);
    const target = within(panel)
      .getByRole("button", { name: `播放 ${d.title}` })
      .closest("[draggable]")!;
    fireEvent.dragOver(target, { dataTransfer });
    expect(target).toHaveClass(styles.dropBefore);

    const audio = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts.at(-1) as HTMLMediaElement;
    fireEvent.ended(audio);
    expect(await within(player).findByText(b.title)).toBeTruthy();
    const nextTarget = within(panel)
      .getByRole("button", { name: `播放 ${d.title}` })
      .closest("[draggable]")!;
    expect(nextTarget).not.toHaveClass(styles.dropBefore);
    fireEvent.dragOver(nextTarget, { dataTransfer });
    expect(nextTarget).not.toHaveClass(styles.dropBefore);
    fireEvent.drop(panel, { dataTransfer });
    expect(within(panel).getAllByRole("button", { name: `播放 ${c.title}` })[0]).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue, index: 1 });

    const stillUpcoming = within(panel)
      .getAllByRole("button", { name: `播放 ${c.title}` })[0]
      .closest("[draggable]")!;
    fireEvent.dragStart(stillUpcoming, { dataTransfer });
    await user.click(within(stillUpcoming as HTMLElement).getByRole("button", { name: `从队列移除 ${c.title}` }));
    fireEvent.drop(panel, { dataTransfer });
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue: [a.id, b.id, c.id, d.id], index: 1 });

    const remaining = within(panel)
      .getByRole("button", { name: `播放 ${c.title}` })
      .closest("[draggable]")!;
    fireEvent.dragStart(remaining, { dataTransfer });
    fireEvent.drop(panel, { dataTransfer });
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue: [a.id, b.id, d.id, c.id], index: 1 });
  });

  it("keeps a pending drag valid when playback advances but its occurrence stays upcoming", async () => {
    const [a, b, c] = library;
    const d = track("file:advance-tail", { title: "新歌" });
    const key = "a-nas.music.user:u1.player";
    const queue = [a.id, b.id, c.id, d.id];
    localStorage.setItem(key, JSON.stringify({ queue, index: 0, shuffle: false, repeat: "off", position: 0 }));
    server.use(
      ...musicHandlers({ tracks: [...library, d] }),
      http.post("/api/v1/music/plays", () => new HttpResponse(null, { status: 204 })),
    );
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    const player = screen.getByRole("contentinfo", { name: "播放控制" });
    expect(await within(player).findByText(a.title)).toBeTruthy();
    await user.click(within(player).getByRole("button", { name: "播放队列" }));
    const panel = await screen.findByRole("complementary", { name: "播放队列" });
    await user.click(within(player).getByRole("button", { name: /^播放$/ }));
    const row = within(panel)
      .getByRole("button", { name: `播放 ${c.title}` })
      .closest("[draggable]")!;
    const drag = new Map<string, string>();
    const dataTransfer = {
      getData: (type: string) => drag.get(type) ?? "",
      setData: (type: string, value: string) => drag.set(type, value),
    };
    fireEvent.dragStart(row, { dataTransfer });
    const audio = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts.at(-1) as HTMLMediaElement;
    fireEvent.ended(audio);
    expect(await within(player).findByText(b.title)).toBeTruthy();
    fireEvent.drop(panel, { dataTransfer });
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue: [a.id, b.id, d.id, c.id], index: 1 });
  });

  it("rejects a queue drag retired by shuffle and unshuffle", async () => {
    const [a, b, c] = library;
    const d = track("file:advance-tail", { title: "新歌" });
    const key = "a-nas.music.user:u1.player";
    const queue = [a.id, b.id, c.id, d.id];
    localStorage.setItem(key, JSON.stringify({ queue, index: 0, shuffle: false, repeat: "off", position: 0 }));
    server.use(
      ...musicHandlers({ tracks: [...library, d] }),
      http.post("/api/v1/music/plays", () => new HttpResponse(null, { status: 204 })),
    );
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    const player = screen.getByRole("contentinfo", { name: "播放控制" });
    expect(await within(player).findByText(a.title)).toBeTruthy();
    await user.click(within(player).getByRole("button", { name: "播放队列" }));
    const panel = await screen.findByRole("complementary", { name: "播放队列" });
    await user.click(within(player).getByRole("button", { name: /^播放$/ }));
    const row = within(panel)
      .getByRole("button", { name: `播放 ${c.title}` })
      .closest("[draggable]")!;
    const drag = new Map<string, string>();
    const dataTransfer = {
      getData: (type: string) => drag.get(type) ?? "",
      setData: (type: string, value: string) => drag.set(type, value),
    };
    fireEvent.dragStart(row, { dataTransfer });
    const shuffle = within(player).getByRole("button", { name: "随机播放" });
    await user.click(shuffle);
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ shuffle: true });
    await user.click(shuffle);
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue, index: 0, shuffle: false });
    fireEvent.drop(panel, { dataTransfer });
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue, index: 0 });
  });

  it("rejects a queue drag retired by repeat-all wrap", async () => {
    const [a, b, c] = library;
    const d = track("file:advance-tail", { title: "新歌" });
    const key = "a-nas.music.user:u1.player";
    const queue = [a.id, b.id, c.id, d.id];
    localStorage.setItem(key, JSON.stringify({ queue, index: 1, shuffle: false, repeat: "all", position: 0 }));
    server.use(
      ...musicHandlers({ tracks: [...library, d] }),
      http.post("/api/v1/music/plays", () => new HttpResponse(null, { status: 204 })),
    );
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    const player = screen.getByRole("contentinfo", { name: "播放控制" });
    expect(await within(player).findByText(b.title)).toBeTruthy();
    await user.click(within(player).getByRole("button", { name: "播放队列" }));
    const panel = await screen.findByRole("complementary", { name: "播放队列" });
    await user.click(within(player).getByRole("button", { name: /^播放$/ }));
    const row = within(panel)
      .getByRole("button", { name: `播放 ${c.title}` })
      .closest("[draggable]")!;
    const drag = new Map<string, string>();
    const dataTransfer = {
      getData: (type: string) => drag.get(type) ?? "",
      setData: (type: string, value: string) => drag.set(type, value),
    };
    fireEvent.dragStart(row, { dataTransfer });
    const audio = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts.at(-1) as HTMLMediaElement;
    for (const next of [c, d, a]) {
      fireEvent.ended(audio);
      expect(await within(player).findByText(next.title)).toBeTruthy();
    }
    fireEvent.drop(panel, { dataTransfer });
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue, index: 0 });
  });

  it("clears only upcoming entries from a shuffled queue and preserves the current song and original order", async () => {
    const [a, b, c] = library;
    const d = track("file:queue-extra", { title: "待播的合成歌曲" });
    const key = "a-nas.music.user:u1.player";
    const queue = [b.id, a.id, b.id, c.id, d.id, a.id];
    const original = [a.id, b.id, c.id, a.id, b.id, d.id];
    localStorage.setItem(key, JSON.stringify({ queue, original, index: 2, shuffle: true, repeat: "one", position: 0 }));
    server.use(...musicHandlers({ tracks: [...library, d] }));
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    const player = screen.getByRole("contentinfo", { name: "播放控制" });
    expect(await within(player).findByText(b.title)).toBeTruthy();
    await user.click(within(player).getByRole("button", { name: "播放队列" }));
    const panel = await screen.findByRole("complementary", { name: "播放队列" });
    expect(within(panel).getByRole("button", { name: `播放 ${d.title}` })).toBeTruthy();
    const starts = [...played];

    await user.click(within(panel).getByRole("button", { name: "清空接下来" }));
    expect(within(panel).queryByText("接下来播放")).toBeNull();
    expect(within(panel).queryByRole("button", { name: "清空接下来" })).toBeNull();
    expect(within(player).getByText(b.title)).toBeTruthy();
    const expectedOriginal = [a.id, b.id, b.id];
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      queue: [b.id, a.id, b.id],
      original: expectedOriginal,
      index: 2,
      repeat: "one",
      shuffle: true,
    });

    await user.click(within(player).getByRole("button", { name: "随机播放" }));
    expect(within(player).getByText(b.title)).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      queue: expectedOriginal,
      index: 2,
      repeat: "one",
      shuffle: false,
    });
    expect(played).toEqual(starts);
  });

  it("clears an unshuffled queue with no current song without starting audio or creating an original order", async () => {
    const key = "a-nas.music.user:u1.player";
    localStorage.setItem(
      key,
      JSON.stringify({ queue: library.map(({ id }) => id), index: -1, shuffle: false, repeat: "off", position: 0 }),
    );
    server.use(...musicHandlers({ tracks: library }));
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText(library[0].title);
    const player = screen.getByRole("contentinfo", { name: "播放控制" });
    await user.click(within(player).getByRole("button", { name: "播放队列" }));
    const panel = await screen.findByRole("complementary", { name: "播放队列" });
    await user.click(within(panel).getByRole("button", { name: "清空接下来" }));
    expect(within(panel).getByText("队列是空的")).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: "清空接下来" })).toBeNull();
    const state = JSON.parse(localStorage.getItem(key)!);
    expect(state).toMatchObject({ queue: [], index: -1, shuffle: false, repeat: "off" });
    expect(state.original).toBeUndefined();
    expect(played).toEqual([]);
  });
});

it("keeps the chosen duplicate occurrence when shuffle is switched on and back off", async () => {
  const [a, b, c] = library;
  const queue = [a.id, b.id, a.id, c.id];
  const key = "a-nas.music.user:u1.player";
  localStorage.setItem(
    key,
    JSON.stringify({
      queue,
      index: 2,
      shuffle: false,
      repeat: "off",
      position: 63,
    }),
  );
  server.use(...musicHandlers({ tracks: library }));
  const user = userEvent.setup();
  render(<MusicPanel userId="user:u1" />);
  const panel = within(screen.getByRole("contentinfo", { name: "播放控制" }));
  const shuffle = panel.getByRole("button", { name: "随机播放" });
  await panel.findByText(a.title);
  await user.click(shuffle);
  await user.click(shuffle);
  const saved = JSON.parse(localStorage.getItem(key)!);
  expect(saved).toMatchObject({ queue, index: 2, shuffle: false });
  expect(played).toEqual([]);
  await user.click(panel.getByRole("button", { name: "下一首" }));
  expect(await panel.findByText(c.title)).toBeInTheDocument();
});

it("keeps the later occurrence after removing the other copy and reopening music", async () => {
  const [a, b, c] = library;
  const key = "a-nas.music.user:u1.player";
  localStorage.setItem(
    key,
    JSON.stringify({
      original: [a.id, b.id, a.id, c.id],
      queue: [a.id, c.id, a.id, b.id],
      originalPositions: [2, 3, 0, 1],
      index: 0,
      shuffle: true,
      repeat: "off",
      position: 63,
    }),
  );
  server.use(...musicHandlers({ tracks: library }));
  const user = userEvent.setup();
  const mounted = render(<MusicPanel userId="user:u1" />);
  const controls = () => within(screen.getByRole("contentinfo", { name: "播放控制" }));
  await controls().findByText(a.title);
  await user.click(controls().getByRole("button", { name: "播放队列" }));
  const queue = within(await screen.findByRole("complementary", { name: "播放队列" }));
  await user.click(queue.getByRole("button", { name: `从队列移除 ${a.title}` }));
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      original: [b.id, a.id, c.id],
      originalPositions: [1, 2, 0],
      index: 0,
    }),
  );
  mounted.unmount();
  render(<MusicPanel userId="user:u1" />);
  await controls().findByText(a.title);
  await user.click(controls().getByRole("button", { name: "随机播放" }));
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue: [b.id, a.id, c.id], index: 1, shuffle: false });
  expect(played).toEqual([]);
});

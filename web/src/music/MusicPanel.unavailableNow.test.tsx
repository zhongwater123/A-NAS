import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import styles from "./music.module.css";
import { AudioFixture, audios } from "./testAudio";
import { track } from "./testTracks";

sizedScrollers();

const id = "user:current-missing";
const key = `a-nas.music.${id}.player`;
const a = track("file:a", {
  title: "A 旧曲名",
  artists: ["旧歌手"],
  album: "旧专辑",
  coverId: "old-cover",
  durationMs: 200_000,
});
const b = track("file:b", { title: "B 另一首歌", durationMs: 200_000 });
const c = track("file:c", { title: "C 第三首歌", durationMs: 200_000 });
const player = () => within(screen.getByRole("contentinfo", { name: "播放控制" }));
const queue = () => within(screen.getByRole("complementary", { name: "播放队列" }));

function setup(initial = [a, b, c]) {
  localStorage.clear();
  setSession(session({ id, username: "current", role: "member" }, { csrfToken: "fixture" }));
  audios.length = 0;
  vi.stubGlobal("Audio", AudioFixture);
  let version = 1;
  let items = initial;
  let scans = 0;
  let reads = 0;
  let records = 0;
  server.use(...musicHandlers({ tracks: items }));
  server.use(
    http.get("/api/v1/music/tracks", ({ response }) => {
      reads++;
      return response(200).json({ version, items });
    }),
    http.post("/api/v1/music/library/scan", ({ response }) => {
      scans++;
      return response(202).json(musicStatus(items.length, { version }));
    }),
    http.post("/api/v1/music/plays", ({ response }) => {
      records++;
      return response(204).empty();
    }),
  );
  const scan = async (next: typeof items) => {
    version++;
    items = next;
    const before = reads;
    fireEvent.click(screen.getByRole("button", { name: "重新扫描音乐库" }));
    await waitFor(() => expect(reads).toBe(before + 1));
  };
  return { scan, records: () => records, scans: () => scans, reads: () => reads };
}

it.each([false, true])("keeps selected unavailable queue item explicit after real scan, paused=%s", async (paused) => {
  const fx = setup();
  const mounted = render(<MusicPanel userId={id} />);
  try {
    fireEvent.doubleClick(await screen.findByText(a.title));
    await waitFor(() => expect(audios[0]?.play).toHaveBeenCalledOnce());
    const audio = audios[0];
    const src = audio.src;
    act(() => {
      audio.currentTime = 31;
      audio.dispatchEvent(new Event("timeupdate"));
    });
    if (paused) fireEvent.click(player().getByRole("button", { name: "暂停" }));
    fireEvent.click(player().getByRole("button", { name: "播放队列" }));
    expect(queue().getByText(a.title)).toBeVisible();
    await fx.scan([b, c]);
    await waitFor(() => expect(player().queryByText(a.title)).not.toBeInTheDocument());
    expect(player().queryByText(a.artists![0])).not.toBeInTheDocument();
    expect(queue().queryByText(a.title)).not.toBeInTheDocument();
    expect(audio.src).toBe(src);
    expect(audio.currentTime).toBe(31);
    expect(audio.play).toHaveBeenCalledOnce();
    expect(audio.paused).toBe(paused);
    expect(fx.records()).toBe(0);
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ index: 0 });
    expect(queue().getByText(b.title)).toBeVisible();
    expect(player().getByRole("button", { name: paused ? "播放" : "暂停" })).toBeEnabled();
    expect(player().queryByText("选一首歌开始播放")).not.toBeInTheDocument();
    expect(player().queryByText("当前歌曲暂未在曲库中")).toBeVisible();
    expect(queue().queryByText("当前歌曲暂未在曲库中")).toBeVisible();
    if (paused) {
      expect(player().queryByText("音频仍在播放")).not.toBeInTheDocument();
      expect(queue().queryByText("音频仍在播放")).not.toBeInTheDocument();
    } else {
      expect(player().getByText("音频仍在播放")).toBeVisible();
      expect(queue().getByText("音频仍在播放")).toBeVisible();
    }

    const fresh = { ...a, title: "新曲名", artists: ["新歌手"], coverId: "fresh-cover" };
    await fx.scan([fresh, b, c]);
    expect(await player().findByText(fresh.title)).toBeVisible();
    expect(queue().getByText(fresh.title)).toBeVisible();
    expect(player().getByText(fresh.artists[0])).toBeVisible();
    expect(player().queryByText("当前歌曲暂未在曲库中")).not.toBeInTheDocument();
    expect(queue().queryByText("当前歌曲暂未在曲库中")).not.toBeInTheDocument();
    expect(audio.src).toBe(src);
    expect(audio.currentTime).toBe(31);
    expect(audio.play).toHaveBeenCalledOnce();
    expect(audio.paused).toBe(paused);
    expect(fx.records()).toBe(0);
    expect(fx.scans()).toBe(3);
    expect(fx.reads()).toBe(3);
  } finally {
    mounted.unmount();
    vi.unstubAllGlobals();
  }
});

it("shows an unloaded selected item after manual next, then restores metadata without autoplay", async () => {
  const fx = setup();
  const mounted = render(<MusicPanel userId={id} />);
  try {
    fireEvent.doubleClick(await screen.findByText(a.title));
    await waitFor(() => expect(audios[0]?.play).toHaveBeenCalledOnce());
    const audio = audios[0];
    expect(audio.src).toContain("file%3Aa");
    fireEvent.click(player().getByRole("button", { name: "播放队列" }));
    await fx.scan([a, c]);
    await waitFor(() => expect(queue().queryByText(b.title)).not.toBeInTheDocument());
    fireEvent.click(player().getByRole("button", { name: "下一首" }));
    expect(audio.src).toBe("");
    expect(audio.paused).toBe(true);
    expect(audio.play).toHaveBeenCalledOnce();
    expect(player().getByRole("button", { name: "播放" })).toBeDisabled();
    expect(queue().getByText(c.title)).toBeVisible();
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ index: 1 });
    expect(player().queryByText("选一首歌开始播放")).not.toBeInTheDocument();
    expect(player().queryByText("当前歌曲暂未在曲库中")).toBeVisible();
    expect(queue().queryByText("当前歌曲暂未在曲库中")).toBeVisible();
    const fresh = { ...b, title: "回来的曲目" };
    await fx.scan([a, fresh, c]);
    expect(await player().findByText(fresh.title)).toBeVisible();
    expect(queue().getByText(fresh.title)).toBeVisible();
    expect(audio.src).toContain("file%3Ab");
    expect(audio.paused).toBe(true);
    expect(audio.play).toHaveBeenCalledOnce();
    expect(player().getByRole("button", { name: "播放" })).toBeEnabled();
    expect(fx.records()).toBe(0);
    expect(fx.scans()).toBe(3);
    expect(fx.reads()).toBe(3);
  } finally {
    mounted.unmount();
    vi.unstubAllGlobals();
  }
});

it("keeps genuine empty-queue controls and idle copy", async () => {
  setup();
  const mounted = render(<MusicPanel userId={id} />);
  try {
    await screen.findByText(b.title);
    fireEvent.click(player().getByRole("button", { name: "播放队列" }));
    expect(audios[0].play).not.toHaveBeenCalled();
    expect(player().getByRole("button", { name: "播放" })).toBeDisabled();
    expect(player().getByText("选一首歌开始播放")).toBeVisible();
    expect(queue().getByText("队列是空的")).toBeVisible();
    expect(player().queryByText("当前歌曲暂未在曲库中")).not.toBeInTheDocument();
  } finally {
    mounted.unmount();
    vi.unstubAllGlobals();
  }
});

it.each(["button", "space", "system"] as const)("cannot retry a failed omitted selected stream via %s", async (via) => {
  const fx = setup();
  const descriptor = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler>();
  Object.defineProperty(navigator, "mediaSession", {
    configurable: true,
    value: {
      setActionHandler: (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
        if (handler) handlers.set(action, handler);
        else handlers.delete(action);
      },
    },
  });
  const mounted = render(<MusicPanel userId={id} />);
  try {
    fireEvent.doubleClick(await screen.findByText(a.title));
    await waitFor(() => expect(audios[0]?.play).toHaveBeenCalledOnce());
    const audio = audios[0];
    const src = audio.src;
    act(() => {
      audio.currentTime = 41;
      audio.dispatchEvent(new Event("timeupdate"));
    });
    fireEvent.click(player().getByRole("button", { name: "暂停" }));
    await fx.scan([b, c]);
    await waitFor(() => expect(player().queryByText(a.title)).not.toBeInTheDocument());
    const button = player().getByRole("button", { name: "播放" });
    expect(button).toBeEnabled(); // Retained healthy loaded source is resumable.
    act(() => audio.dispatchEvent(new Event("error")));
    expect(button).toBeDisabled();
    if (via === "button") fireEvent.click(button);
    if (via === "space") fireEvent.keyDown(screen.getByRole("contentinfo", { name: "播放控制" }), { key: " " });
    if (via === "system") {
      const play = handlers.get("play");
      expect(play).toBeDefined();
      act(() => play?.({ action: "play" }));
    }
    expect(audio.src).toBe(src);
    expect(audio.currentTime).toBe(41);
    expect(audio.play).toHaveBeenCalledOnce();
    expect(audio.paused).toBe(true);
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ queue: [a.id, b.id, c.id], index: 0, position: 41 });
    await fx.scan([a, b, c]);
    await player().findByText(a.title);
    expect(audio.play).toHaveBeenCalledOnce();
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2));
    expect(audio.src).toContain("file%3Aa");
    expect(fx.records()).toBe(0);
  } finally {
    mounted.unmount();
    vi.unstubAllGlobals();
    if (descriptor) Object.defineProperty(navigator, "mediaSession", descriptor);
    else Reflect.deleteProperty(navigator, "mediaSession");
  }
});

it("does not recreate a failed omitted transcoded stream through explicit seek or previous restart", async () => {
  const decoded = { ...a, transcode: true };
  const fx = setup([decoded, b, c]);
  const mounted = render(<MusicPanel userId={id} />);
  try {
    fireEvent.doubleClick(await screen.findByText(a.title));
    await waitFor(() => expect(audios[0]?.play).toHaveBeenCalledOnce());
    const audio = audios[0];
    const src = audio.src;
    act(() => {
      audio.currentTime = 41;
      audio.dispatchEvent(new Event("timeupdate"));
    });
    fireEvent.click(player().getByRole("button", { name: "暂停" }));
    await fx.scan([b, c]);
    await waitFor(() => expect(player().queryByText(a.title)).not.toBeInTheDocument());
    const slider = player().getByRole("slider", { name: "播放进度" });
    const captured = new Set<number>();
    Object.defineProperties(slider, {
      setPointerCapture: { value: (pointer: number) => captured.add(pointer) },
      hasPointerCapture: { value: (pointer: number) => captured.has(pointer) },
      releasePointerCapture: { value: (pointer: number) => captured.delete(pointer) },
      getBoundingClientRect: { value: () => new DOMRect(0, 0, 100, 10) },
    });
    fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 60 });
    expect(slider).toHaveAttribute("aria-valuenow", "120");
    act(() => audio.dispatchEvent(new Event("error")));
    expect(captured.has(1)).toBe(false);
    expect(slider).toHaveAttribute("aria-valuenow", "41");
    expect(slider).toHaveAttribute("aria-disabled", "true");
    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 80 });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(audio.src).toBe(src);
    expect(slider).toHaveAttribute("aria-valuenow", "41");
    fireEvent.click(player().getByRole("button", { name: "上一首" }));
    expect(audio.src).toBe(src);
    expect(slider).toHaveAttribute("aria-valuenow", "41");
    expect(audio.play).toHaveBeenCalledOnce();
    expect(fx.records()).toBe(0);
    await fx.scan([decoded, b, c]);
    await player().findByText(a.title);
    expect(audio.play).toHaveBeenCalledOnce();
    expect(slider).not.toHaveAttribute("aria-disabled");
    expect(slider).toHaveAttribute("aria-valuenow", "41");
    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 90 });
    expect(audio.src).toBe(src);
    fireEvent.click(player().getByRole("button", { name: "播放" }));
    await waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2));
  } finally {
    mounted.unmount();
    vi.unstubAllGlobals();
  }
});

it.each([false, true])(
  "does not present failed missing audio as playing during pending skip, cancel=%s",
  async (cancel) => {
    const fx = setup();
    const mounted = render(<MusicPanel userId={id} />);
    try {
      fireEvent.doubleClick(await screen.findByText(a.title));
      await waitFor(() => expect(audios[0]?.play).toHaveBeenCalledOnce());
      const audio = audios[0];
      const src = audio.src;
      fireEvent.click(player().getByRole("button", { name: "播放队列" }));
      await fx.scan([b, c]);
      await waitFor(() => expect(player().getByText("当前歌曲暂未在曲库中")).toBeVisible());
      expect(player().getByText("音频仍在播放")).toBeVisible();
      expect(queue().getByText("音频仍在播放")).toBeVisible();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      act(() => audio.dispatchEvent(new Event("error")));
      expect(player().queryByText("音频仍在播放")).not.toBeInTheDocument();
      expect(queue().queryByText("音频仍在播放")).not.toBeInTheDocument();
      expect(queue().getByText("当前歌曲暂未在曲库中").closest("div")?.querySelector(`.${styles.muEq}`)).toHaveClass(
        styles.paused,
      );
      expect(player().getByRole("button", { name: "暂停" })).toBeEnabled();
      if (cancel) fireEvent.click(player().getByRole("button", { name: "暂停" }));
      act(() => vi.advanceTimersByTime(1200));
      if (cancel) {
        expect(audio.src).toBe(src);
        expect(audio.play).toHaveBeenCalledOnce();
        expect(player().getByRole("button", { name: "播放" })).toBeDisabled();
        expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ index: 0 });
      } else {
        expect(audio.src).toContain("file%3Ab");
        expect(audio.play).toHaveBeenCalledTimes(2);
        expect(player().getByText(b.title)).toBeVisible();
        expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ index: 1 });
      }
      expect(fx.records()).toBe(0);
    } finally {
      mounted.unmount();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);

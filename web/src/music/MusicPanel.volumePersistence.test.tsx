import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();

function setup(single = false) {
  const id = "user:volGate";
  const key = `a-nas.music.${id}.player`;
  localStorage.clear();
  setSession(session({ id, username: "fixture", role: "member" }, { csrfToken: "fixture" }));
  const tracks = [
    track("file:a", { title: "Alpha", durationMs: 200_000 }),
    track("file:b", { title: "Beta", durationMs: 220_000 }),
    track("file:c", { title: "Gamma", durationMs: 180_000 }),
  ];
  const saved = {
    queue: (single ? [tracks[0]] : tracks).map((t) => t.id),
    index: 0,
    position: 63,
    volume: 0.8,
    muted: false,
    shuffle: false,
    repeat: "off",
  };
  localStorage.setItem(key, JSON.stringify(saved));
  server.use(...musicHandlers({ tracks }));
  let isPaused = true;
  vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(() => isPaused);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    isPaused = false;
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    if (!isPaused) {
      isPaused = true;
      this.dispatchEvent(new Event("pause"));
    }
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  const source = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
  const savedWrites: Array<typeof saved> = [];
  const raw = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
    if (k === key) savedWrites.push(JSON.parse(v));
    return raw.call(this, k, v);
  });
  const view = render(
    <div data-window-id="music">
      <MusicPanel userId={id} />
    </div>,
  );
  return { id, key, saved, tracks, savedWrites, source, play, pause, view };
}
function capture(slider: HTMLElement) {
  const pointers = new Set<number>();
  Object.defineProperties(slider, {
    setPointerCapture: { value: (p: number) => pointers.add(p) },
    hasPointerCapture: { value: (p: number) => pointers.has(p) },
    releasePointerCapture: { value: (p: number) => pointers.delete(p) },
    getBoundingClientRect: { value: () => new DOMRect(0, 0, 100, 10) },
  });
  return pointers;
}
const panel = () => within(screen.getByRole("contentinfo", { name: "播放控制" }));
const volume = () => panel().getByRole("slider", { name: "音量" });
const currentStorage = (key: string) => JSON.parse(localStorage.getItem(key)!);
const down = (s: HTMLElement, n: number) => fireEvent.pointerDown(s, { pointerId: 1, button: 0, clientX: n });
const move = (s: HTMLElement, n: number) => fireEvent.pointerMove(s, { pointerId: 1, clientX: n });

it.each(["up", "cancel", "lost"] as const)(
  "defers only volume drag persistence and flushes on owner %s",
  async (end) => {
    const fx = setup();
    try {
      expect(await panel().findByText("Alpha")).toBeVisible();
      const slider = volume(),
        pointers = capture(slider);
      const audio = fx.source.mock.contexts.at(-1) as HTMLMediaElement;
      fx.savedWrites.length = 0;
      down(slider, 20);
      move(slider, 35);
      move(slider, 47);
      expect(audio.volume).toBeCloseTo(0.47);
      expect(slider).toHaveAttribute("aria-valuenow", "47");
      expect(fx.savedWrites).toHaveLength(0);
      expect(currentStorage(fx.key).volume).toBeCloseTo(0.8);
      fireEvent.pointerCancel(slider, { pointerId: 2 });
      expect(pointers.has(1)).toBe(true);
      expect(fx.savedWrites).toHaveLength(0);
      if (end === "up") fireEvent.pointerUp(slider, { pointerId: 1, clientX: 90 });
      else if (end === "cancel") fireEvent.pointerCancel(slider, { pointerId: 1 });
      else {
        pointers.delete(1);
        fireEvent.lostPointerCapture(slider, { pointerId: 1 });
      }
      expect(pointers.has(1)).toBe(false);
      expect(currentStorage(fx.key).volume).toBeCloseTo(0.47);
      expect(fx.savedWrites).toHaveLength(1);
      expect(fx.play).not.toHaveBeenCalled();
      fireEvent.keyDown(slider, { key: "ArrowRight" });
      expect(audio.volume).toBeCloseTo(0.52);
      expect(currentStorage(fx.key).volume).toBeCloseTo(0.52);
      expect(fx.savedWrites).toHaveLength(2);
      fireEvent.click(panel().getByRole("button", { name: "静音" }));
      expect(currentStorage(fx.key).muted).toBe(true);
      expect(fx.savedWrites).toHaveLength(3);
      expect(currentStorage(fx.key).queue).toEqual(fx.saved.queue);
    } finally {
      fx.view.unmount();
      vi.restoreAllMocks();
    }
  },
);

it("structural/keyboard/pause/pagehide and close save immediately inside a volume gesture", async () => {
  const fx = setup();
  try {
    expect(await panel().findByText("Alpha")).toBeVisible();
    const slider = volume();
    capture(slider);
    fx.savedWrites.length = 0;
    down(slider, 25);
    move(slider, 33);
    expect(fx.savedWrites).toHaveLength(0);
    fireEvent.click(panel().getByRole("button", { name: "下一首" }));
    await waitFor(() => expect(panel().getByText("Beta")).toBeVisible());
    expect(currentStorage(fx.key)).toMatchObject({ queue: fx.saved.queue, index: 1, volume: 0.33 });
    const starts = fx.play.mock.calls.length;
    const afterNext = fx.savedWrites.length;
    move(slider, 41);
    expect(fx.savedWrites).toHaveLength(afterNext);
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(currentStorage(fx.key).volume).toBeCloseTo(0.46);
    const afterKeyboard = fx.savedWrites.length;
    move(slider, 49);
    expect(fx.savedWrites).toHaveLength(afterKeyboard);
    fireEvent.click(panel().getByRole("button", { name: "暂停" }));
    expect(currentStorage(fx.key).volume).toBeCloseTo(0.49);
    const afterPause = fx.savedWrites.length;
    move(slider, 57);
    expect(fx.savedWrites).toHaveLength(afterPause);
    const srcWrites = fx.source.mock.calls.length;
    const pageHide = new Event("pagehide");
    Object.defineProperty(pageHide, "persisted", { value: true });
    act(() => window.dispatchEvent(pageHide));
    expect(currentStorage(fx.key).volume).toBeCloseTo(0.57);
    const pageShow = new Event("pageshow");
    Object.defineProperty(pageShow, "persisted", { value: true });
    act(() => window.dispatchEvent(pageShow));
    expect(fx.play.mock.calls).toHaveLength(starts);
    expect(fx.source.mock.calls).toHaveLength(srcWrites);
    const afterPage = fx.savedWrites.length;
    move(slider, 64);
    expect(fx.savedWrites).toHaveLength(afterPage);
    fx.view.unmount();
    expect(currentStorage(fx.key)).toMatchObject({ queue: fx.saved.queue, index: 1, volume: 0.64 });
    render(<MusicPanel userId={fx.id} />);
    expect(await panel().findByText("Beta")).toBeVisible();
    expect(volume()).toHaveAttribute("aria-valuenow", "64");
    expect(fx.play.mock.calls).toHaveLength(starts);
    expect(panel().getByRole("button", { name: "播放" })).toBeEnabled();
  } finally {
    vi.restoreAllMocks();
  }
});

it("minimizing retires captured volume drag and persists final volume", async () => {
  const fx = setup();
  try {
    expect(await panel().findByText("Alpha")).toBeVisible();
    const slider = volume(),
      pointers = capture(slider);
    fx.savedWrites.length = 0;
    down(slider, 22);
    move(slider, 34);
    expect(fx.savedWrites).toHaveLength(0);
    expect(pointers.has(1)).toBe(true);
    const frame = fx.view.container.querySelector<HTMLElement>("[data-window-id]")!;
    act(() => {
      frame.hidden = true;
    });
    await waitFor(() => expect(pointers.has(1)).toBe(false));
    expect(currentStorage(fx.key).volume).toBeCloseTo(0.34);
    const count = fx.savedWrites.length;
    act(() => {
      frame.hidden = false;
    });
    await waitFor(() => expect(volume()).toBeVisible());
    move(slider, 95);
    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 95 });
    expect(currentStorage(fx.key).volume).toBeCloseTo(0.34);
    expect(fx.savedWrites).toHaveLength(count);
    expect(fx.play).not.toHaveBeenCalled();
  } finally {
    fx.view.unmount();
    vi.restoreAllMocks();
  }
});

it("same index next on a one-entry queue still saves the new selection generation", async () => {
  const fx = setup(true);
  try {
    expect(await panel().findByText("Alpha")).toBeVisible();
    const slider = volume();
    capture(slider);
    fx.savedWrites.length = 0;
    down(slider, 22);
    move(slider, 33);
    expect(fx.savedWrites).toHaveLength(0);
    fireEvent.click(panel().getByRole("button", { name: "下一首" }));
    await waitFor(() =>
      expect(currentStorage(fx.key)).toMatchObject({ queue: fx.saved.queue, index: 0, position: 0, volume: 0.33 }),
    );
    const count = fx.savedWrites.length;
    move(slider, 44);
    expect(fx.savedWrites).toHaveLength(count);
    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 44 });
    expect(currentStorage(fx.key).volume).toBeCloseTo(0.44);
    expect(fx.savedWrites).toHaveLength(count + 1);
    expect(fx.play).not.toHaveBeenCalled();
  } finally {
    fx.view.unmount();
    vi.restoreAllMocks();
  }
});

it.each(["keyboard", "mute"] as const)(
  "ordinary %s save survives a pointer change in the same React commit",
  async (kind) => {
    const fx = setup();
    try {
      expect(await panel().findByText("Alpha")).toBeVisible();
      const slider = volume();
      capture(slider);
      fx.savedWrites.length = 0;
      down(slider, 25);
      move(slider, 33);
      expect(fx.savedWrites).toHaveLength(0);
      act(() => {
        if (kind === "keyboard") fireEvent.keyDown(slider, { key: "ArrowRight" });
        else fireEvent.click(panel().getByRole("button", { name: "静音" }));
        move(slider, 44);
      });
      expect(slider).toHaveAttribute("aria-valuenow", "44");
      expect(currentStorage(fx.key).volume).toBeCloseTo(0.44);
      const count = fx.savedWrites.length;
      move(slider, 51);
      expect(fx.savedWrites).toHaveLength(count);
      fireEvent.pointerUp(slider, { pointerId: 1, clientX: 51 });
      expect(currentStorage(fx.key).volume).toBeCloseTo(0.51);
    } finally {
      fx.view.unmount();
      vi.restoreAllMocks();
    }
  },
);

it("same index new generation stays an immediate boundary in a volume commit", async () => {
  const fx = setup(true);
  try {
    expect(await panel().findByText("Alpha")).toBeVisible();
    const slider = volume();
    capture(slider);
    fx.savedWrites.length = 0;
    down(slider, 22);
    move(slider, 33);
    expect(fx.savedWrites).toHaveLength(0);
    act(() => {
      fireEvent.click(panel().getByRole("button", { name: "下一首" }));
      move(slider, 44);
    });
    await waitFor(() =>
      expect(currentStorage(fx.key)).toMatchObject({ queue: fx.saved.queue, index: 0, position: 0, volume: 0.44 }),
    );
    const count = fx.savedWrites.length;
    move(slider, 55);
    expect(fx.savedWrites).toHaveLength(count);
    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 55 });
    expect(currentStorage(fx.key).volume).toBeCloseTo(0.55);
  } finally {
    fx.view.unmount();
    vi.restoreAllMocks();
  }
});

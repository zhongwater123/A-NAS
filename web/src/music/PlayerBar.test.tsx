import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MusicContext } from "./context";
import { buildIndex } from "./library";
import { PlayerBar } from "./PlayerBar";
import { usePlayer } from "./player";
import { track } from "./testTracks";

const a = track("file:a", { title: "第一首", durationMs: 100_000 });
const b = track("file:b", { title: "第二首", durationMs: 100_000, transcode: true });
const index = buildIndex([a, b]);
const emptyIndex = buildIndex([]);
const doNothing = () => undefined;

function Playback({ queue, ready = true, startAt = 0 }: { queue: string[]; ready?: boolean; startAt?: number }) {
  const loadedIndex = ready ? index : emptyIndex;
  const player = usePlayer({
    storageKey: "test.player",
    tracks: loadedIndex.byId,
    ready,
    onPlayed: doNothing,
    onError: doNothing,
  });
  return (
    <MusicContext.Provider
      value={{
        index: loadedIndex,
        player,
        favorites: new Set(),
        favoritesReady: true,
        playlists: [],
        open: doNothing,
        markFavorites: doNothing,
        toggleFavorite: doNothing,
        showMenu: doNothing,
        addToPlaylist: doNothing,
      }}
    >
      <button type="button" onClick={() => player.play(queue, startAt)}>
        播放测试队列
      </button>
      <button type="button" onClick={() => player.remove(0)}>
        移除第一首
      </button>
      <PlayerBar view={undefined} onView={doNothing} />
    </MusicContext.Provider>
  );
}

const played: HTMLMediaElement[] = [];
beforeEach(() => {
  localStorage.clear();
  played.length = 0;
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    played.push(this);
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function start(queue = [a.id, b.id], startAt = 0) {
  render(<Playback queue={queue} startAt={startAt} />);
  fireEvent.click(screen.getByRole("button", { name: "播放测试队列" }));
  const slider = screen.getByRole("slider", { name: "播放进度" });
  return { slider, captured: simulateCapture(slider), element: played[0] };
}

function simulateCapture(slider: HTMLElement) {
  const captured = new Set<number>();
  // jsdom has no physical capture, so route events to the target explicitly.
  Object.defineProperties(slider, {
    setPointerCapture: { value: (id: number) => captured.add(id) },
    hasPointerCapture: { value: (id: number) => captured.has(id) },
    releasePointerCapture: { value: (id: number) => captured.delete(id) },
    getBoundingClientRect: { value: () => new DOMRect(0, 0, 100, 10) },
  });
  return captured;
}

describe("playback progress drag", () => {
  it("drops the old preview and cannot seek the next song after it starts", () => {
    const { slider, captured, element } = start();
    slider.focus();
    fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 30 });
    fireEvent.pointerMove(slider, { pointerId: 1, clientX: 60 });
    expect(slider).toHaveAttribute("aria-valuenow", "60");
    expect(element.currentTime).toBe(0);

    fireEvent.ended(element);
    expect(element.src).toMatch(/file%3Ab\/stream$/);
    const previewAfterAdvance = slider.getAttribute("aria-valuenow");
    const releasedAfterAdvance = !captured.has(1);
    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 70 });
    expect(element.src).toMatch(/file%3Ab\/stream$/);
    expect(slider).toHaveFocus();
    expect(previewAfterAdvance).toBe("0");
    expect(releasedAfterAdvance).toBe(true);

    // Starting a new scrub on this decoded song still seeks once on release,
    // and leaves paused playback paused.
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    const starts = play.mock.calls.length;
    fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 35 });
    fireEvent.pointerMove(slider, { pointerId: 1, clientX: 50 });
    expect(element.src).toMatch(/file%3Ab\/stream$/);
    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 65 });
    expect(element.src).toMatch(/file%3Ab\/stream\?start=65\.000$/);
    expect(play.mock.calls.length).toBe(starts);
    expect(slider).toHaveAttribute("aria-valuenow", "65");

    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider).toHaveAttribute("aria-valuenow", "70");
  });

  it("retires a drag when the next queue entry is the same track again", () => {
    const { slider, captured, element } = start([a.id, a.id, b.id]);
    fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 50 });
    fireEvent.ended(element);
    expect(element.src).toMatch(/file%3Aa\/stream$/);
    const previewAfterAdvance = slider.getAttribute("aria-valuenow");
    const releasedAfterAdvance = !captured.has(1);
    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 60 });
    expect(element.currentTime).toBe(0);
    expect(previewAfterAdvance).toBe("0");
    expect(releasedAfterAdvance).toBe(true);
  });

  it("does not interrupt a drag when only the playing entry's queue position moves", () => {
    // The queue drawer cannot move the playing entry (#1277); removing an
    // entry before it moves its position.
    const { slider, captured, element } = start([b.id, a.id], 1);
    fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 35 });
    fireEvent.click(screen.getByRole("button", { name: "移除第一首" }));
    expect(slider).toHaveAttribute("aria-valuenow", "35");
    expect(captured.has(1)).toBe(true);
    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 65 });
    expect(element.currentTime).toBe(65);
  });

  it("only cancels the owning pointer and never seeks after capture is cancelled or lost", () => {
    const { slider, captured, element } = start();
    fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 30 });
    fireEvent.pointerCancel(slider, { pointerId: 2 });
    expect(slider).toHaveAttribute("aria-valuenow", "30");

    fireEvent.pointerCancel(slider, { pointerId: 1 });
    expect(slider).toHaveAttribute("aria-valuenow", "0");
    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 80 });
    expect(element.currentTime).toBe(0);

    fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 40 });
    captured.delete(1);
    fireEvent.lostPointerCapture(slider, { pointerId: 1 });
    expect(slider).toHaveAttribute("aria-valuenow", "0");
    fireEvent.pointerUp(slider, { pointerId: 1, clientX: 85 });
    expect(element.currentTime).toBe(0);
  });

  it("keeps volume immediate and independent of track transitions", () => {
    const { element } = start();
    const volume = screen.getByRole("slider", { name: "音量" });
    const captured = simulateCapture(volume);
    fireEvent.pointerDown(volume, { pointerId: 1, button: 0, clientX: 45 });
    expect(element.volume).toBe(0.45);
    fireEvent.ended(element);
    expect(captured.has(1)).toBe(true);
    fireEvent.pointerMove(volume, { pointerId: 1, clientX: 55 });
    expect(element.volume).toBe(0.55);
    fireEvent.pointerUp(volume, { pointerId: 1, clientX: 75 });
    expect(element.volume).toBe(0.55);
  });
});

function restorePaused(queue = [a.id]) {
  localStorage.setItem("test.player", JSON.stringify({ queue, index: 0, position: 40 }));
  const source = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
  render(<Playback queue={queue} />);
  const element = source.mock.contexts[0] as HTMLMediaElement;
  const slider = screen.getByRole("slider", { name: "播放进度" });
  expect(element).toBeInstanceOf(HTMLMediaElement);
  expect(slider).toHaveAttribute("aria-valuenow", "40");
  return { element, slider };
}

function announceMetadata(element: HTMLMediaElement) {
  Object.defineProperty(element, "duration", { value: 100, configurable: true });
  fireEvent.loadedMetadata(element);
  fireEvent.timeUpdate(element);
}

describe("restored playback position", () => {
  it("keeps a deliberate keyboard seek when native metadata arrives late", () => {
    const { element, slider } = restorePaused();
    expect(element.src).toMatch(/file%3Aa\/stream$/);
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(element.currentTime).toBe(45);

    announceMetadata(element);

    expect(element.currentTime).toBe(45);
    expect(slider).toHaveAttribute("aria-valuenow", "45");
    expect(played).toHaveLength(0);
  });

  it("keeps a deliberate restart at zero when native metadata arrives late", () => {
    const { element, slider } = restorePaused();
    fireEvent.click(screen.getByRole("button", { name: "上一首" }));
    expect(slider).toHaveAttribute("aria-valuenow", "0");

    announceMetadata(element);

    expect(element.currentTime).toBe(0);
    expect(slider).toHaveAttribute("aria-valuenow", "0");
    expect(played).toHaveLength(0);
  });

  it("still restores the saved position on native metadata without a new seek", () => {
    const { element, slider } = restorePaused();
    expect(element.currentTime).toBe(0);

    announceMetadata(element);

    expect(element.currentTime).toBe(40);
    expect(slider).toHaveAttribute("aria-valuenow", "40");
    expect(played).toHaveLength(0);
  });

  it("does not carry a native seek into the next decoded stream URL", () => {
    const { element, slider } = restorePaused([a.id, b.id]);
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(element.currentTime).toBe(45);
    fireEvent.click(screen.getByRole("button", { name: "下一首" }));

    expect(element.src).toMatch(/file%3Ab\/stream$/);
    expect(slider).toHaveAttribute("aria-valuenow", "0");
    expect(played).toHaveLength(1);
  });

  it("preserves seeking from the restored decoded stream without auto-playing", () => {
    const { element, slider } = restorePaused([b.id]);
    expect(element.src).toMatch(/file%3Ab\/stream\?start=40\.000$/);
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    announceMetadata(element);

    expect(element.src).toMatch(/file%3Ab\/stream\?start=45\.000$/);
    expect(slider).toHaveAttribute("aria-valuenow", "45");
    expect(played).toHaveLength(0);
  });
});

describe("playback controls before the library is ready", () => {
  it.each(["keyboard seek", "previous button"])(
    "does not drop the saved position after %s without a source",
    (input) => {
      const queue = [a.id];
      localStorage.setItem("test.player", JSON.stringify({ queue, index: 0, position: 40 }));
      const source = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
      const { rerender } = render(<Playback queue={queue} ready={false} />);
      const slider = screen.getByRole("slider", { name: "播放进度" });
      expect(slider).toHaveAttribute("aria-valuemax", "0");
      expect(source).not.toHaveBeenCalled();

      if (input === "keyboard seek") fireEvent.keyDown(slider, { key: "ArrowRight" });
      else fireEvent.click(screen.getByRole("button", { name: "上一首" }));
      fireEvent(window, new Event("pagehide"));
      const persisted = JSON.parse(localStorage.getItem("test.player") ?? "null");
      rerender(<Playback queue={queue} ready />);
      const element = source.mock.contexts[0] as HTMLMediaElement;
      expect(element.src).toMatch(/file%3Aa\/stream$/);
      announceMetadata(element);

      expect(element.currentTime).toBe(40);
      expect(slider).toHaveAttribute("aria-valuenow", "40");
      expect(persisted.position).toBe(40);
      expect(played).toHaveLength(0);
    },
  );
});

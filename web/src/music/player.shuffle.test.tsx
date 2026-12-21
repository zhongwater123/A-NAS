import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { usePlayer } from "./player";
import { track } from "./testTracks";

let instances: AudioFixture[];
class AudioFixture extends EventTarget {
  paused = true;
  duration = 200;
  private url = "";
  currentTime = 0;
  buffered = { length: 0 };
  play = vi.fn(async () => {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
  });
  pause = () => {
    if (!this.paused) {
      this.paused = true;
      this.dispatchEvent(new Event("pause"));
    }
  };
  load = () => undefined;
  get src() {
    return this.url;
  }
  set src(value: string) {
    this.url = value;
    this.currentTime = 0;
  }
  getAttribute = (key: string) => (key === "src" ? this.url || null : null);
  removeAttribute = (key: string) => {
    if (key === "src") this.src = "";
  };
  constructor() {
    super();
    instances.push(this);
  }
}
const key = "fixture.player.refresh";
const options = (transcode = false) => ({
  storageKey: key,
  tracks: new Map([["song", track("song", { durationMs: 200_000, transcode })]]),
  ready: true,
  onPlayed: vi.fn(),
  onError: vi.fn(),
});
beforeEach(() => {
  instances = [];
  vi.stubGlobal("Audio", AudioFixture);
  localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const repeated = ["song", "x", "song", "y"];
const repeatedOptions = () => ({
  ...options(),
  tracks: new Map(["song", "x", "y", "z"].map((id) => [id, track(id, { durationMs: 200_000 })])),
});
const checkpointQueue = () => {
  window.dispatchEvent(new Event("pagehide"));
  return localStorage.getItem(key)!;
};

it("round trips a paused second occurrence through shuffle, window close, and unshuffle", () => {
  const settings = repeatedOptions();
  const live = renderHook(() => usePlayer(settings));
  act(() => live.result.current.play(repeated, 2));
  act(() => {
    instances[0].currentTime = 63;
    instances[0].dispatchEvent(new Event("timeupdate"));
    live.result.current.toggle();
  });
  act(() => live.result.current.toggleShuffle());
  const checkpoint = checkpointQueue();
  expect(JSON.parse(checkpoint)).toMatchObject({
    position: 63,
    index: 0,
    shuffle: true,
  });
  expect(JSON.parse(checkpoint).originalPositions[0]).toBe(2);
  live.unmount();
  localStorage.setItem(key, checkpoint);
  const cold = renderHook(() => usePlayer(settings));
  const fresh = instances[1];
  act(() => fresh.dispatchEvent(new Event("loadedmetadata")));
  act(() => cold.result.current.toggleShuffle());
  expect(cold.result.current.queue).toEqual(repeated);
  expect(cold.result.current.index).toBe(2);
  expect(cold.result.current.time.get().position).toBe(63);
  expect(fresh.currentTime).toBe(63);
  expect(fresh.play).not.toHaveBeenCalled();
  act(() => cold.result.current.next());
  expect(cold.result.current.current?.id).toBe("y");
});

it.each([false, true])("maintains exact positions after insert and move, then optional clear: %s", (clear) => {
  localStorage.setItem(
    key,
    JSON.stringify({
      original: repeated,
      queue: ["song", "y", "song", "x"],
      originalPositions: [2, 3, 0, 1],
      index: 0,
      shuffle: true,
      position: 63,
    }),
  );
  const { result } = renderHook(() => usePlayer(repeatedOptions()));
  act(() => result.current.playNext(["z"]));
  expect(JSON.parse(checkpointQueue()).originalPositions).toEqual([2, 4, 3, 0, 1]);
  act(() => result.current.enqueue(["y"]));
  // #1277: only upcoming rows move, against the queue the drag started from.
  act(() => result.current.move(5, 1, result.current.queue, result.current.queueTraversal));
  expect(JSON.parse(checkpointQueue())).toMatchObject({
    index: 0,
    originalPositions: [2, 5, 4, 3, 0, 1],
  });
  if (clear) {
    act(() => result.current.clearUpcoming());
    expect(JSON.parse(checkpointQueue())).toMatchObject({
      original: ["song"],
      originalPositions: [0],
    });
  }
  act(() => result.current.toggleShuffle());
  expect(result.current.queue).toEqual(clear ? ["song"] : [...repeated, "z", "y"]);
  expect(result.current.index).toBe(clear ? 0 : 2);
  expect(instances[0].play).not.toHaveBeenCalled();
});

it.each([undefined, [2, 2, 0, 1]])(
  "falls back without dropping queue or position for a missing or invalid map: %j",
  (map) => {
    localStorage.setItem(
      key,
      JSON.stringify({
        original: repeated,
        queue: ["song", "y", "song", "x"],
        originalPositions: map,
        index: 0,
        shuffle: true,
        position: 63,
      }),
    );
    const { result } = renderHook(() => usePlayer(repeatedOptions()));
    act(() => instances[0].dispatchEvent(new Event("loadedmetadata")));
    act(() => result.current.toggleShuffle());
    expect(result.current.queue).toEqual(repeated);
    expect(result.current.index).toBe(0);
    expect(result.current.time.get().position).toBe(63);
    expect(instances[0].play).not.toHaveBeenCalled();
  },
);

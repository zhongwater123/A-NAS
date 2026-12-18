import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Timeline } from "../api/client";
import { SLOWEST } from "../lib/shots";
import { VenusFake } from "../mocks/fake";
import { FilmPlayer, type PlayheadState, type PlayheadStore, type Trouble } from "./player";

// The preview engine without React (docs/specs/videocut-web-layers.md, step
// 5): media elements made here, the page's state a plain store, and the
// song's time set by hand and told with timeupdate, as a browser tells it.
// jsdom plays nothing; a video has a frame, or fails, when a test says so.
// The page's own tests, through the player's controls, are
// screens/cut/Player.test.tsx.
let fake: VenusFake;
let workId: string;

// What a browser would keep for each element: playing or not, and how much it has loaded.
const playing = new WeakSet<HTMLMediaElement>();
const loaded = new WeakMap<HTMLMediaElement, number>();

beforeEach(() => {
  fake = new VenusFake();
  workId = fake.made("k", [
    { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
  ]).id;
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    playing.add(this);
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    playing.delete(this);
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(function (this: HTMLMediaElement) {
    return !playing.has(this);
  });
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockImplementation(function (this: HTMLMediaElement) {
    return loaded.get(this) ?? 0;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function found<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`no ${what}`);
  return value;
}

// pageState is the page's shared state as the player sees it, as
// app/cut/cutStore's store keeps it: a change that changes nothing tells no one.
function pageState(): PlayheadStore & { set: (change: Partial<PlayheadState>) => void } {
  let state: PlayheadState = { playhead: 0, activePart: 1, dragging: false, reloads: 0 };
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set: (change: Partial<PlayheadState>) => {
      const keys = Object.keys(change) as (keyof PlayheadState)[];
      if (keys.every((key) => Object.is(state[key], change[key]))) return;
      state = { ...state, ...change };
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// watchTimes records what is written to an element's currentTime from now
// on (a seek), and still writes it.
function watchTimes() {
  const set = vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set");
  return (element: HTMLMediaElement) =>
    set.mock.calls.filter((_, i) => set.mock.contexts[i] === element).map(([t]) => t);
}

// load says a picture has a frame to show, or could not be loaded.
function load(video: HTMLVideoElement, ok = true) {
  if (ok) loaded.set(video, HTMLMediaElement.HAVE_ENOUGH_DATA);
  video.dispatchEvent(new Event(ok ? "loadeddata" : "error"));
}

// previewPool is a player with its song and six pictures, playing a film
// of one-second shots in the parts given, each of its own video, every
// video's proxy made. It starts at the film's start, paused; a shot in
// front with no frame says it failed after wait.
function previewPool(
  parts: number[],
  overrides: Partial<Timeline["shots"][number]>[] = [],
  { songFrom = 0, wait = 10_000 } = {},
) {
  const store = pageState();
  const player = new FilmPlayer(store);
  player.setWait(wait);
  const videos = Array.from({ length: 6 }, () => document.createElement("video"));
  const audio = document.createElement("audio");
  const close = player.attach(audio, ...videos);
  const timeline = fake.timeline(workId);
  const shots = parts.map((part, i) => ({
    ...timeline.shots[i],
    part,
    assetId: `asset-${i}`,
    start: i,
    end: i + 1,
    ...overrides[i],
  }));
  const assets = shots.map(({ assetId }) => ({ ...fake.assetsOf(workId)[0], assetId, proxy: "ready" as const }));
  player.setProxies(assets);
  player.setFilm({ workId, shots, duration: parts.length, songFrom });
  return { player, videos, audio, store, assets, shots, close };
}

// songAt moves the song to t seconds and tells the player, as a playing song does.
function songAt(audio: HTMLAudioElement, t: number) {
  audio.currentTime = t;
  audio.dispatchEvent(new Event("timeupdate"));
}

describe("the song as the clock", () => {
  it("writes the playhead as the song plays, less where the film starts in it, and the part it crosses into", () => {
    const { player, audio, store, close } = previewPool([1, 1, 2, 2], [], { songFrom: 10 });
    expect(audio.getAttribute("src")).toMatch(/\/song\/audio$/);
    expect(audio.currentTime).toBe(10);
    player.play();
    expect(player.getView().playing).toBe(true);
    songAt(audio, 11.5);
    expect(store.get().playhead).toBe(1.5);
    expect(store.get().activePart).toBe(1);
    songAt(audio, 12.25);
    expect(store.get()).toMatchObject({ playhead: 2.25, activePart: 2 });
    close();
  });

  it("follows a playhead written elsewhere as a seek, and pauses when the member starts dragging it", () => {
    const { player, audio, videos, store, close } = previewPool([1, 1, 1], [], { songFrom: 4 });
    store.set({ playhead: 2.5 });
    expect(audio.currentTime).toBe(6.5);
    expect(videos[player.getView().front].getAttribute("src")).toMatch(/\/asset-2\/proxy$/);
    player.play();
    store.set({ dragging: true });
    expect(player.getView().playing).toBe(false);
    expect(playing.has(audio)).toBe(false);
    close();
  });

  it("stops at the end on the last frame, and plays again from the start", () => {
    const { player, audio, store, close } = previewPool([1, 1]);
    player.play();
    songAt(audio, 2);
    expect(player.getView().playing).toBe(false);
    expect(store.get().playhead).toBe(2);
    player.play();
    expect(store.get().playhead).toBe(0);
    expect(audio.currentTime).toBe(0);
    close();
  });

  it("plays each picture at its shot's speed, no slower than SLOWEST, and holds the last frame once a slowed shot runs out", () => {
    const { player, videos, audio, close } = previewPool([1, 1], [{ speed: 0.5 }, { speed: 0.01, from: 0, to: 0.005 }]);
    player.play();
    const front = videos[player.getView().front];
    expect(front.playbackRate).toBe(0.5);
    songAt(audio, 1.5);
    const slowed = videos[player.getView().front];
    expect(slowed.playbackRate).toBe(SLOWEST);
    // 0.5 s at 1/16 is past the 0.005 s of video: it holds its last frame.
    expect(slowed.currentTime).toBe(0.005);
    expect(playing.has(slowed)).toBe(false);
    close();
  });
});

describe("troubles", () => {
  it("pauses and tells the song failing, paused or playing, and a play refused", async () => {
    const { player, audio, close } = previewPool([1, 1]);
    const told: Trouble[] = [];
    player.onTrouble((trouble) => told.push(trouble));
    player.play();
    audio.dispatchEvent(new Event("error"));
    expect(player.getView().playing).toBe(false);
    expect(told).toEqual(["song"]);
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.reject(new DOMException("no source", "NotSupportedError")),
    );
    player.play();
    await vi.waitFor(() => expect(told).toEqual(["song", "song"]));
    expect(player.getView().playing).toBe(false);
    close();
  });

  it("says a shot with no frame for the wait failed; 重试 loads it alone from a new address; the third failure is told", () => {
    vi.useFakeTimers();
    const { player, videos, close } = previewPool([1, 1], [], { wait: 100 });
    const told: Trouble[] = [];
    player.onTrouble((trouble) => told.push(trouble));
    const front = videos[player.getView().front];
    const url = front.getAttribute("src");
    vi.advanceTimersByTime(99);
    expect(player.getView()).toMatchObject({ picture: false, failed: false });
    vi.advanceTimersByTime(1);
    expect(player.getView().failed).toBe(true);
    for (const time of [1, 2]) {
      player.retryPicture();
      expect(front.getAttribute("src")).toBe(`${url}?retry=${time}`);
      expect(player.getView().failed).toBe(false);
      vi.advanceTimersByTime(100);
    }
    expect(player.getView().failed).toBe(true);
    expect(told).toEqual(["picture"]);
    load(front);
    expect(player.getView()).toMatchObject({ picture: true, failed: false });
    close();
  });

  it("takes back a failure while the network is down, and waits again once it is back", () => {
    vi.useFakeTimers();
    const { player, close } = previewPool([1, 1], [], { wait: 100 });
    vi.advanceTimersByTime(100);
    expect(player.getView().failed).toBe(true);
    player.setOffline(true);
    expect(player.getView().failed).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(player.getView().failed).toBe(false);
    player.setOffline(false);
    vi.advanceTimersByTime(100);
    expect(player.getView().failed).toBe(true);
    close();
  });

  it("waits for a proxy not made yet without failing, and loads it again from a new address once it is", () => {
    vi.useFakeTimers();
    const { player, videos, assets, close } = previewPool([1, 1], [], { wait: 100 });
    player.setProxies(assets.map((asset, i) => (i === 0 ? { ...asset, proxy: "pending" as const } : asset)));
    vi.advanceTimersByTime(1000);
    expect(player.getView()).toMatchObject({ failed: false, awaiting: true });
    const front = videos[player.getView().front];
    const url = front.getAttribute("src");
    player.setProxies(assets);
    expect(front.getAttribute("src")).not.toBe(url);
    expect(front.getAttribute("src")).toMatch(/\/asset-0\/proxy\?retry=\d+$/);
    expect(player.getView().awaiting).toBe(false);
    close();
  });
});

describe("the pictures it keeps", () => {
  it("lets the song and the pictures go when it is let go", () => {
    const { videos, audio, close } = previewPool([1, 1, 1]);
    expect(videos.filter((video) => video.hasAttribute("src")).length).toBeGreaterThan(0);
    close();
    expect(audio.hasAttribute("src")).toBe(false);
    expect(videos.some((video) => video.hasAttribute("src"))).toBe(false);
  });

  it("returns to the retained copy that shows the wanted frame, without a seek", () => {
    const { player, videos, store, close } = previewPool(
      [1, 1, 1, 1, 1],
      [{ from: 0 }, { assetId: "asset-0", from: 0.5 }, {}, {}, { assetId: "asset-0", from: 0.5 }],
    );
    load(videos[player.getView().front]);
    const ready = videos[player.getView().next];
    load(ready);
    store.set({ playhead: 2 });
    const seeks = watchTimes();

    store.set({ playhead: 4 });
    expect(videos[player.getView().front]).toBe(ready);
    expect(seeks(ready)).toEqual([]);
    expect(player.getView().picture).toBe(true);
    close();
  });

  it("keeps a decoded foreground proxy through a quick paused return while it is still loading (#952)", () => {
    const { player, videos, store, close } = previewPool([1, 1, 2, 2]);
    const original = videos[player.getView().front];
    load(original);
    vi.spyOn(HTMLMediaElement.prototype, "networkState", "get").mockImplementation(function (this: HTMLMediaElement) {
      return this === original ? HTMLMediaElement.NETWORK_LOADING : HTMLMediaElement.NETWORK_IDLE;
    });
    const sources = vi.spyOn(HTMLMediaElement.prototype, "src", "set");

    store.set({ playhead: 2 });
    expect(original).toHaveAttribute("src");
    store.set({ playhead: 0 });
    expect(videos[player.getView().front]).toBe(original);
    expect(sources.mock.contexts).not.toContain(original);
    close();
  });

  it("retries a failed idle prefetch when promoted to the foreground (#952)", () => {
    const { player, videos, store, close } = previewPool([1, 1, 1]);
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    const staged = found(
      videos.find(
        (video) =>
          video.getAttribute("src")?.endsWith("/proxy") &&
          video !== videos[player.getView().front] &&
          video !== videos[player.getView().next],
      ),
      "staged proxy",
    );
    const url = staged.getAttribute("src");
    load(staged, false);

    store.set({ playhead: 2 });
    expect(videos[player.getView().front]).toBe(staged);
    expect(staged.getAttribute("src")).toBe(`${url}?retry=1`);
    close();
  });

  it("takes the prepared next picture even when the outgoing one is at the same source time", () => {
    const { player, videos, store, close } = previewPool(
      [1, 1],
      [
        { from: 0, to: 1 },
        { assetId: "asset-0", from: 1, to: 2 },
      ],
    );
    const current = videos[player.getView().front];
    const next = videos[player.getView().next];
    current.currentTime = next.currentTime;
    load(current);
    load(next);

    store.set({ playhead: 1 });
    expect(videos[player.getView().front]).toBe(next);
    close();
  });

  it("retries a failed idle prefetch once when it becomes the next shot", () => {
    const { player, videos, store, close } = previewPool([1, 1, 1]);
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    const staged = found(
      videos.find((video) => video.src.endsWith("/asset-2/proxy")),
      "staged proxy",
    );
    const url = staged.getAttribute("src");
    load(staged, false);

    store.set({ playhead: 1 });
    expect(videos[player.getView().next]).toBe(staged);
    expect(staged.getAttribute("src")).toBe(`${url}?retry=1`);
    load(staged, false);
    store.set({ playhead: 1.25 });
    expect(staged.getAttribute("src")).toBe(`${url}?retry=1`);
    close();
  });

  it.each(["pending", "failed", "ready"] as const)(
    "warms ready shots after the %s next proxy's failed request is idle",
    (proxy) => {
      const { player, videos, assets, close } = previewPool([1, 1, 1]);
      const next = videos[player.getView().next];
      let loading = true;
      vi.spyOn(HTMLMediaElement.prototype, "networkState", "get").mockImplementation(function (this: HTMLMediaElement) {
        return this === next && loading ? HTMLMediaElement.NETWORK_LOADING : HTMLMediaElement.NETWORK_IDLE;
      });
      player.setProxies(assets.map((asset, i) => (i === 1 ? { ...asset, proxy } : asset)));
      load(videos[player.getView().front]);
      expect(videos.some((video) => video.src.endsWith("/asset-2/proxy"))).toBe(false);
      loading = false;
      load(next, false);
      expect(videos.some((video) => video.src.endsWith("/asset-2/proxy"))).toBe(true);
      close();
    },
  );

  it("warms another ready shot in the current part as soon as playback is paused (#955)", () => {
    const { player, videos, close } = previewPool([1, 1, 1]);
    const hasThirdProxy = () => videos.some((video) => video.src.endsWith("/asset-2/proxy"));

    player.play();
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    expect(player.getView().playing).toBe(true);
    expect(hasThirdProxy()).toBe(false);

    player.pause();

    expect(hasThirdProxy()).toBe(true);
    close();
  });

  it("does not warm the previous part when the song crosses a part boundary before pausing (#955)", () => {
    const { player, videos, audio, store, close } = previewPool([1, 1, 1, 2]);

    player.play();
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    // The clock advanced without a timeupdate or animation frame yet.
    audio.currentTime = 3;
    player.pause();

    expect(store.get().activePart).toBe(2);
    expect(videos.some((video) => video.src.endsWith("/asset-2/proxy"))).toBe(false);
    close();
  });

  it("resumes warming ready shots when the playhead is released at the same time", () => {
    const { player, videos, store, close } = previewPool([1, 1, 1]);
    store.set({ dragging: true });
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    expect(videos.some((video) => video.src.endsWith("/asset-2/proxy"))).toBe(false);

    store.set({ dragging: false });
    expect(videos.some((video) => video.src.endsWith("/asset-2/proxy"))).toBe(true);
    close();
  });

  it("makes room for the new part's prefetch when the retained pool is full (#952)", () => {
    const setSource = found(Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src")?.set, "setter");
    vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (
      this: HTMLMediaElement,
      url: string,
    ) {
      loaded.delete(this);
      setSource.call(this, url);
    });
    const { player, videos, store, close } = previewPool([1, 1, 1, 1, 1, 1, 2, 2, 2]);
    const pictureFor = (index: number) =>
      videos.find((video) => video.getAttribute("src")?.endsWith(`/asset-${index}/proxy`));
    for (let shot = 0; shot < 6; shot++) load(found(pictureFor(shot), `proxy ${shot}`));

    store.set({ playhead: 6 });
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    expect(pictureFor(8)).toBeDefined();
    close();
  });
});

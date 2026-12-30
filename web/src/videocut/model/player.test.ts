import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Timeline } from "../api/client";
import { SLOWEST } from "../lib/shots";
import { blendStyles, dimmed } from "../lib/transitions";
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

// network says which elements still download.
const network = (loading: (element: HTMLMediaElement) => boolean) =>
  vi.spyOn(HTMLMediaElement.prototype, "networkState", "get").mockImplementation(function (this: HTMLMediaElement) {
    return loading(this) ? HTMLMediaElement.NETWORK_LOADING : HTMLMediaElement.NETWORK_IDLE;
  });

// forgetOnNewSource makes a new address have nothing loaded, as in a browser.
function forgetOnNewSource() {
  const setSource = found(Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src")?.set, "setter");
  vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (this: HTMLMediaElement, url: string) {
    loaded.delete(this);
    setSource.call(this, url);
  });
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

  it("plays on when the song is paused and played again before either is told", async () => {
    const { player, audio, close } = previewPool([1, 1]);
    // As a browser: what play and pause change is told in a later task.
    const told = { pause: 0, play: 0 };
    const tell = (element: HTMLMediaElement, type: "pause" | "play") => {
      if (element !== audio || told.pause + told.play >= 20) return;
      told[type]++;
      setTimeout(() => element.dispatchEvent(new Event(type)), 0);
    };
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      if (!playing.has(this)) tell(this, "play");
      playing.add(this);
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
      if (playing.has(this)) tell(this, "pause");
      playing.delete(this);
    });
    const settled = () => new Promise((done) => setTimeout(done, 30));
    player.play();
    await settled();
    audio.pause();
    void audio.play();
    await settled();
    expect(told).toEqual({ pause: 1, play: 2 });
    expect(player.getView().playing).toBe(true);
    expect(playing.has(audio)).toBe(true);
    // The other way round, it stays paused.
    player.pause();
    await settled();
    void audio.play();
    audio.pause();
    await settled();
    expect(told).toEqual({ pause: 3, play: 3 });
    expect(player.getView().playing).toBe(false);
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
    // Slower than an element can play, it is stepped with the song: 0.5 s at
    // 1/100 is all 0.005 s of video, so it holds its last frame.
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

describe("the fade at the film's end", () => {
  // The filter of a picture faded to lit, as an element's style gives it back.
  function shade(lit: number) {
    const { style } = document.createElement("video");
    style.filter = dimmed(lit);
    return style.filter;
  }

  // Two shots of three seconds, the last coming in by a transition or cut to.
  function ending(change: Partial<Timeline["shots"][number]> = {}) {
    const long = { start: 0, end: 3, from: 2, to: 5, speed: 1, sourceDuration: 9 };
    const pool = previewPool([1, 1], [long, { ...long, start: 3, end: 6, ...change }]);
    // The film is as long as its shots.
    pool.player.setFilm({ workId, shots: pool.shots, duration: 6, songFrom: 0 });
    pool.videos.forEach((video) => load(video));
    const front = () => pool.videos[pool.player.getView().front];
    return { ...pool, front };
  }
  const dissolve = { transition: { kind: "dissolve", duration: 0.4 } } as const;

  it.each([
    ["cut to", {}],
    ["with a transition", dissolve],
  ])("fades the last shot, %s, to black in its last second, and nothing before", (_, change) => {
    const { player, audio, front, videos, close } = ending(change);
    player.play();
    for (const t of [1, 2.5, 2.9, 3.1, 3.5, 4.9]) {
      songAt(audio, t);
      for (const video of videos) expect(video.style.filter ?? "").toBe("");
    }
    songAt(audio, 5.5);
    expect(front().style.filter).toBe(shade(0.5));
    songAt(audio, 6);
    expect(player.getView().playing).toBe(false);
    expect(front().style.filter).toBe(shade(0));
    close();
  });

  it("stays as it is while paused, follows the playhead dragged, and is gone when played again", () => {
    const { player, audio, front, store, close } = ending(dissolve);
    player.play();
    songAt(audio, 5.5);
    player.pause();
    expect(front().style.filter).toBe(shade(0.5));
    store.set({ dragging: true });
    store.set({ playhead: 5.75 });
    expect(front().style.filter).toBe(shade(0.25));
    store.set({ playhead: 4 });
    expect(front().style.filter).toBe("");
    store.set({ playhead: 6 });
    store.set({ dragging: false });
    expect(front().style.filter).toBe(shade(0));
    player.play();
    expect(store.get().playhead).toBe(0);
    expect(front().style.filter).toBe("");
    songAt(audio, 1);
    expect(front().style.filter).toBe("");
    close();
  });

  it("keeps the last frame dark through a seek back within its video, and lights it once that is done", () => {
    const { player, audio, front, store, close } = ending();
    player.play();
    songAt(audio, 6);
    const last = front();
    const seeking = vi.spyOn(last, "seeking", "get").mockReturnValue(true);
    store.set({ playhead: 3.5 });
    expect(front()).toBe(last);
    expect(last.style.filter).toBe(shade(0));
    seeking.mockReturnValue(false);
    last.dispatchEvent(new Event("seeked"));
    expect(last.style.filter).toBe("");
    close();
  });

  it("lights a picture not on screen at once on a jump back to it, before its seek is done", () => {
    const { audio, player, videos, store, front, close } = ending();
    player.play();
    songAt(audio, 6);
    const last = front();
    store.set({ playhead: 0.5 });
    expect(front()).not.toBe(last);
    vi.spyOn(last, "seeking", "get").mockReturnValue(true);
    store.set({ playhead: 3.5 });
    expect(front()).toBe(last);
    expect(player.getView().visible).not.toBe(videos.indexOf(last));
    expect(last.style.filter).toBe("");
    close();
  });

  it("keeps the fade on the still held in the last shot's place through a jump", () => {
    const long = { from: 2, to: 4, speed: 1, sourceDuration: 9 };
    const { player, videos, audio, store, shots, close } = previewPool(
      [1, 1, 1],
      [0, 2, 4].map((start) => ({ ...long, start, end: start + 2 })),
    );
    player.setFilm({ workId, shots, duration: 6, songFrom: 0 });
    videos.forEach((video) => load(video));
    vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(1280);
    vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(720);
    const canvas = document.createElement("canvas");
    Object.defineProperty(canvas, "getContext", { value: () => ({ drawImage: vi.fn() }) });
    const detach = player.attachStill(canvas);
    player.play();
    songAt(audio, 5.5);
    const last = videos[player.getView().front];
    network((element) => element === last);
    vi.spyOn(HTMLMediaElement.prototype, "seeking", "get").mockImplementation(function (this: HTMLMediaElement) {
      return this !== last;
    });
    store.set({ playhead: 0.5 });
    expect(player.getView()).toMatchObject({ still: true, visible: -1 });
    expect(canvas.style.filter).toBe(shade(0.5));
    detach();
    close();
  });

  it("fades both pictures when the last shot is so short that its transition still runs", () => {
    const { player, audio, videos, close } = ending({ ...dissolve, start: 3, end: 3.42, from: 2, to: 2.42 });
    player.play();
    songAt(audio, 2.82);
    songAt(audio, 3.15);
    const dim = shade((3.42 - 3.15) / 0.31);
    expect(videos.filter((video) => video.style.filter === dim)).toHaveLength(2);
    close();
  });
});

describe("the song's fades", () => {
  // A film of ten seconds, starting 20 s into its song.
  function tenSeconds() {
    const pool = previewPool([1, 1], [{ end: 5 }, { start: 5, end: 10 }], { songFrom: 20 });
    pool.player.setFilm({ workId, shots: pool.shots, duration: 10, songFrom: 20 });
    return pool;
  }

  it("fades the song in and out with the playhead, on timeupdate alone, and in again when played again", () => {
    // A hidden page draws no frames.
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
    const { player, audio, store, close } = tenSeconds();
    expect(audio.volume).toBe(0);
    player.play();
    for (const [t, volume] of [
      [0.15, 0.5],
      [0.3, 1],
      [7.5, 1],
      [8.75, 0.5],
      [9.75, 0.1],
      [10, 0],
    ]) {
      songAt(audio, 20 + t);
      expect(audio.volume).toBeCloseTo(volume);
    }
    expect(player.getView().playing).toBe(false);
    player.play();
    expect(store.get().playhead).toBe(0);
    expect(audio.volume).toBe(0);
    songAt(audio, 21);
    expect(audio.volume).toBe(1);
    close();
  });

  it("is as loud as the playhead's place says while paused, dragged or jumped to, muted or not", () => {
    const { player, audio, store, close } = tenSeconds();
    audio.muted = true;
    player.play();
    songAt(audio, 28.75);
    player.pause();
    expect(audio.volume).toBeCloseTo(0.5);
    store.set({ dragging: true });
    store.set({ playhead: 9.5 });
    expect(audio.volume).toBeCloseTo(0.2);
    store.set({ playhead: 4 });
    store.set({ dragging: false });
    expect(audio.volume).toBe(1);
    player.play();
    expect(audio.volume).toBe(1);
    expect(audio.muted).toBe(true);
    close();
  });

  it("goes quieter at once on a jump, and louder only once the song is there", () => {
    const { player, audio, store, close } = tenSeconds();
    player.play();
    songAt(audio, 29.5);
    const seeking = vi.spyOn(audio, "seeking", "get").mockReturnValue(true);
    store.set({ playhead: 5 });
    audio.dispatchEvent(new Event("timeupdate"));
    expect(audio.volume).toBeCloseTo(0.2);
    seeking.mockReturnValue(false);
    audio.dispatchEvent(new Event("seeked"));
    expect(audio.volume).toBe(1);
    seeking.mockReturnValue(true);
    store.set({ playhead: 0 });
    expect(audio.volume).toBe(0);
    close();
  });

  it("follows the film's length when an edit changes it", () => {
    const { player, audio, store, shots, close } = tenSeconds();
    store.set({ playhead: 6 });
    expect(audio.volume).toBe(1);
    player.setFilm({ workId, shots, duration: 7.25, songFrom: 20 });
    expect(audio.volume).toBeCloseTo(0.5);
    close();
  });
});

describe("transitions", () => {
  // Three shots of videos long enough to go on either side; the second dissolves in from 0.8 to 1.2.
  function dissolving(coming: Partial<Timeline["shots"][number]> = {}) {
    const dissolve = { transition: { kind: "dissolve", duration: 0.4 } } as const;
    const long = { from: 2, to: 3, speed: 1, sourceDuration: 8 };
    const pool = previewPool([1, 1, 1], [long, { ...long, ...dissolve, ...coming }, long]);
    pool.videos.forEach((video) => load(video));
    const waiting = pool.videos[pool.player.getView().next].currentTime;
    pool.player.play();
    const front = () => pool.videos[pool.player.getView().front];
    return { ...pool, waiting, front, next: () => pool.videos[pool.player.getView().next] };
  }

  it("brings the next shot in over the one in front before the cut, and lets that go on under it after", () => {
    const { audio, waiting, front, next, close } = dissolving();
    const [first, second] = [front(), next()];
    // From its in point, where a click finds it, to where it comes in: waiting unseen still.
    expect(waiting).toBe(2);
    songAt(audio, 0.5);
    expect(second.currentTime).toBeCloseTo(1.8);
    expect(playing.has(second)).toBe(false);
    songAt(audio, 0.81);
    songAt(audio, 0.9);
    expect(front()).toBe(first);
    expect(playing.has(second)).toBe(true);
    expect(first.style).toMatchObject({ visibility: "visible", zIndex: "-1" });
    expect(second.style).toMatchObject({ visibility: "visible", opacity: "0.25" });
    second.currentTime = 2.1;
    songAt(audio, 1.1);
    expect(front()).toBe(second);
    expect(second.currentTime).toBe(2.1);
    expect(second.style.opacity).toBe("0.75");
    expect(playing.has(first)).toBe(true);
    // The shot after is readied in neither of the two.
    expect([first, second]).not.toContain(next());
    songAt(audio, 1.25);
    expect(playing.has(first)).toBe(false);
    expect(playing.has(second)).toBe(true);
    for (const video of [first, second]) expect(video.style.cssText).toBe("");
    close();
  });

  it("keeps the white of a flash after the cut, whatever else its pictures tell", () => {
    const { audio, front, close } = dissolving({ transition: { kind: "flash", duration: 0.4 } });
    songAt(audio, 0.81);
    songAt(audio, 1.1);
    const { style } = document.createElement("video");
    style.filter = blendStyles("flash", 0.75).into.filter;
    expect(style.filter).not.toBe("");
    expect(front().style.filter).toBe(style.filter);
    front().dispatchEvent(new Event("playing"));
    expect(front().style.filter).toBe(style.filter);
    close();
  });

  // Two shots, the second dissolving in from 1.4, the one in front still loading or not.
  function comingIn(loading: boolean, coming: Partial<Timeline["shots"][number]> = {}) {
    const long = { start: 0, end: 1.6, from: 2, to: 3.6, speed: 1, sourceDuration: 8 };
    const dissolve = { transition: { kind: "dissolve", duration: 0.4 } } as const;
    const pool = previewPool([1, 1], [long, { ...long, start: 1.6, end: 2, ...dissolve, ...coming }]);
    const { front, next } = pool.player.getView();
    pool.videos.forEach((video) => load(video));
    if (loading) loaded.set(pool.videos[front], HTMLMediaElement.HAVE_CURRENT_DATA);
    network((element) => loading && element === pool.videos[front]);
    return { ...pool, second: pool.videos[next] };
  }

  it("moves the next shot to where it comes in at once when the one in front has enough", () => {
    const { player, audio, second, close } = comingIn(false);
    expect(second.currentTime).toBe(2);
    player.play();
    songAt(audio, 0.1);
    expect(second.currentTime).toBeCloseTo(1.8);
    close();
  });

  it("moves it a second before at the latest, while the one in front still loads", () => {
    const { player, audio, second, close } = comingIn(true);
    player.play();
    songAt(audio, 0.3);
    expect(second.currentTime).toBe(2);
    songAt(audio, 0.5);
    expect(second.currentTime).toBeCloseTo(1.8);
    close();
  });

  it("sends it there once, though the video's first picture is a little after that", () => {
    const { player, audio, second, close } = comingIn(false, { from: 0.1, to: 0.5 });
    // Sent before its first picture, a browser's <video> stands at that.
    const { get, set } = found(
      Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime"),
      "currentTime",
    );
    const sent: number[] = [];
    Object.defineProperty(second, "currentTime", {
      get: () => get?.call(second) as number,
      set: (t: number) => {
        sent.push(t);
        set?.call(second, Math.max(t, 0.07));
      },
    });
    player.play();
    for (const t of [0.1, 0.4, 0.7, 1, 1.3, 1.39]) songAt(audio, t);
    expect(sent).toEqual([0]);
    songAt(audio, 1.41);
    expect(second.style.visibility).toBe("visible");
    close();
  });

  it("shows only the shot jumped to, also from the middle of one", () => {
    const { audio, front, videos, store, close } = dissolving();
    songAt(audio, 0.9);
    store.set({ playhead: 0.95 });
    for (const video of videos) expect(video.style.cssText).toBe("");
    store.set({ playhead: 2.5 });
    songAt(audio, 2.6);
    for (const video of videos) expect(playing.has(video)).toBe(video === front());
    close();
  });

  it("stays as it is when paused in the middle, and goes on when played", () => {
    const { audio, player, videos, close } = dissolving();
    songAt(audio, 0.81);
    songAt(audio, 0.9);
    player.pause();
    expect(videos.filter((video) => playing.has(video))).toEqual([]);
    expect(videos.filter((video) => video.style.visibility === "visible")).toHaveLength(2);
    player.play();
    expect(videos.filter((video) => playing.has(video))).toHaveLength(2);
    songAt(audio, 1.3);
    expect(videos.filter((video) => video.style.cssText)).toEqual([]);
    close();
  });

  it("holds the video's first picture until the shot's own when there is nothing that early", () => {
    const { audio, next, close } = dissolving({ from: 0.05, to: 1.05 });
    const second = next();
    songAt(audio, 0.5);
    expect(second.currentTime).toBe(0);
    songAt(audio, 0.9);
    expect(second.style.visibility).toBe("visible");
    expect(playing.has(second)).toBe(false);
    songAt(audio, 0.97);
    expect(playing.has(second)).toBe(true);
    close();
  });

  it("holds the last picture of a video that ends before its length says, rather than playing it again", () => {
    const { audio, front, close } = dissolving();
    const first = front();
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    songAt(audio, 0.9);
    // Played to its end, a browser pauses it: play() would start it again from its first picture.
    vi.spyOn(HTMLMediaElement.prototype, "ended", "get").mockImplementation(function (this: HTMLMediaElement) {
      return this === first;
    });
    playing.delete(first);
    play.mockClear();
    songAt(audio, 0.95);
    songAt(audio, 1.1);
    expect(first.style.visibility).toBe("visible");
    expect(play.mock.contexts).not.toContain(first);
    close();
  });

  it("waits at its in point for the song when played from just before the cut", () => {
    const { audio, player, store, front, next, close } = dissolving();
    player.pause();
    store.set({ playhead: 0.9 });
    const second = next();
    expect(second.currentTime).toBe(2);
    player.play();
    songAt(audio, 0.95);
    expect(second.style.visibility).toBe("visible");
    expect(playing.has(second)).toBe(false);
    songAt(audio, 1.01);
    expect(front()).toBe(second);
    expect(playing.has(second)).toBe(true);
    expect(second.currentTime).toBe(2);
    close();
  });

  it("goes to the shot when cut to while still seeking to where the transition starts", () => {
    const { audio, next, videos, close } = dissolving();
    const second = next();
    songAt(audio, 0.7);
    expect(second.currentTime).toBeCloseTo(1.8);
    vi.spyOn(HTMLMediaElement.prototype, "seeking", "get").mockImplementation(function (this: HTMLMediaElement) {
      return this === second;
    });
    songAt(audio, 0.9);
    songAt(audio, 1.05);
    expect(videos.filter((video) => video.style.cssText)).toEqual([]);
    expect(second.currentTime).toBeCloseTo(2.05);
    close();
  });

  // seeking makes one picture seek till the answer is called.
  function seekingOf(video: HTMLVideoElement) {
    let busy = true;
    vi.spyOn(HTMLMediaElement.prototype, "seeking", "get").mockImplementation(function (this: HTMLMediaElement) {
      return busy && this === video;
    });
    return () => {
      busy = false;
      video.dispatchEvent(new Event("seeked"));
    };
  }

  it("goes to the shot when the one before never had a frame to come in over", () => {
    const { audio, front, next, videos, close } = dissolving();
    const second = next();
    loaded.set(front(), 0);
    front().dispatchEvent(new Event("emptied"));
    songAt(audio, 0.5);
    expect(second.currentTime).toBeCloseTo(1.8);
    songAt(audio, 0.9);
    expect(videos.filter((video) => video.style.cssText)).toEqual([]);
    songAt(audio, 1.01);
    expect(front()).toBe(second);
    expect(second.currentTime).toBeCloseTo(2.01);
    close();
  });

  it("waits at its in point when its seek to where the transition starts is done late", () => {
    const { audio, front, next, close } = dissolving();
    const second = next();
    songAt(audio, 0.7);
    const done = seekingOf(second);
    songAt(audio, 0.85);
    done();
    songAt(audio, 0.9);
    expect(second.currentTime).toBe(2);
    songAt(audio, 0.95);
    expect(second.style.visibility).toBe("visible");
    expect(playing.has(second)).toBe(false);
    songAt(audio, 1.01);
    expect(front()).toBe(second);
    expect(playing.has(second)).toBe(true);
    expect(second.currentTime).toBe(2);
    close();
  });

  it("leaves the next shot's picture alone while a jump back holds it on screen", async () => {
    const { audio, player, store, videos, front, next, close } = dissolving();
    const [first, second] = [front(), next()];
    songAt(audio, 1.5);
    second.currentTime = 2.5;
    expect(front()).toBe(second);
    const landed = seekingOf(first);
    store.set({ playhead: 0.5 });
    expect(front()).toBe(first);
    expect(next()).toBe(second);
    expect(videos[player.getView().visible]).toBe(second);
    songAt(audio, 0.55);
    expect(second.currentTime).toBe(2.5);
    landed();
    expect(videos[player.getView().visible]).toBe(first);
    songAt(audio, 0.6);
    expect(second.currentTime).toBe(2.5);
    // Once the page has drawn it gone, it is laid again, and moved.
    await vi.waitFor(() => expect(second.currentTime).not.toBe(2.5));
    songAt(audio, 0.65);
    expect(second.currentTime).toBeCloseTo(1.8);
    close();
  });

  it("cuts straight to a shot whose picture has no frame by the cut", () => {
    const { audio, front, next, videos, close } = dissolving();
    loaded.set(next(), 0);
    songAt(audio, 0.9);
    songAt(audio, 1.1);
    expect(videos.filter((video) => video.style.cssText)).toEqual([]);
    expect(front().style.visibility).toBe("");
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

  // A jump (a card clicked mid-shot, the playhead dragged) to another
  // picture keeps the one on screen until the picture jumped to has its
  // frame: one waiting at its shot's in point showed that frame first (#952).
  describe("through a jump", () => {
    // pool is a player of three one-second shots at 0, 10 and 20 s of
    // their videos, its first two pictures loaded. A seek lasts until the
    // test says it is done (seeked).
    const pool = () => {
      const seeking = new Set<HTMLMediaElement>();
      vi.spyOn(HTMLMediaElement.prototype, "seeking", "get").mockImplementation(function (this: HTMLMediaElement) {
        return seeking.has(this);
      });
      const setTime = found(Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime")?.set, "setter");
      vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation(function (
        this: HTMLMediaElement,
        t: number,
      ) {
        setTime.call(this, t);
        seeking.add(this);
      });
      const made = previewPool(
        [1, 1, 1],
        [
          { from: 0, to: 1, speed: 1 },
          { from: 10, to: 11, speed: 1 },
          { from: 20, to: 21, speed: 1 },
        ],
      );
      const seeked = (video: HTMLVideoElement) => {
        seeking.delete(video);
        video.dispatchEvent(new Event("seeked"));
      };
      const view = made.player.getView();
      for (const video of [made.videos[view.front], made.videos[view.next]]) {
        seeking.delete(video);
        load(video);
      }
      return { ...made, seeked };
    };

    // frames stands in for requestVideoFrameCallback: tell calls back what
    // a video asked for, with the time of the frame it shows.
    const frames = () => {
      const asked = new Map<HTMLVideoElement, VideoFrameRequestCallback[]>();
      Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", {
        configurable: true,
        value(this: HTMLVideoElement, callback: VideoFrameRequestCallback) {
          asked.set(this, [...(asked.get(this) ?? []), callback]);
          return 0;
        },
      });
      return {
        tell: (video: HTMLVideoElement, mediaTime: number) => {
          const callbacks = asked.get(video) ?? [];
          asked.delete(video);
          for (const callback of callbacks) callback(0, { mediaTime } as VideoFrameCallbackMetadata);
        },
        restore: () => Reflect.deleteProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback"),
      };
    };

    it("keeps the picture on screen until the one jumped to is done seeking", () => {
      const { player, videos, store, seeked, close } = pool();
      const before = player.getView().visible;
      store.set({ playhead: 1.5 });
      const view = player.getView();
      const jumped = videos[view.front];
      expect(view.front).not.toBe(before);
      expect(view.visible).toBe(before);
      expect(view.picture).toBe(true);
      expect(jumped.currentTime).toBe(10.5);
      seeked(jumped);
      expect(player.getView().visible).toBe(player.getView().front);
      close();
    });

    it("shows it once the browser shows its frame there: not the one before its seek, nor one of an earlier jump", () => {
      const { tell, restore } = frames();
      try {
        const { player, videos, store, close } = pool();
        const first = player.getView().visible;
        store.set({ playhead: 1.5 });
        const second = videos[player.getView().front];
        store.set({ playhead: 2.5 });
        const third = videos[player.getView().front];
        expect(third).not.toBe(second);
        tell(second, 10.5);
        tell(third, 20);
        expect(player.getView().visible).toBe(first);
        // At 60 fps the frame for 20.5 s starts 3 ms before it.
        tell(third, 20.497);
        expect(videos[player.getView().visible]).toBe(third);
        close();
      } finally {
        restore();
      }
    });

    it("says the shot jumped to failed after its own wait, though the picture before stays on screen meanwhile", () => {
      vi.useFakeTimers();
      try {
        const { player, store, close } = pool();
        player.setWait(1000);
        const first = player.getView().visible;
        store.set({ playhead: 2.5 });
        expect(player.getView().visible).toBe(first);
        expect(player.getView().failed).toBe(false);
        vi.advanceTimersByTime(1000);
        expect(player.getView().failed).toBe(true);
        expect(player.getView().visible).toBe(player.getView().front);
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    // The next shot's picture has shown its in point already: until its
    // seek into the shot is done, that frame is not the shot's, and the
    // wait for it runs.
    it("says a shot laid ready behind failed when its seek into it does not end, its in point never shown", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, close } = pool();
        player.setWait(1000);
        const before = player.getView().visible;
        store.set({ playhead: 1.5 });
        const jumped = videos[player.getView().front];
        vi.advanceTimersByTime(999);
        expect(player.getView().visible).toBe(before);
        expect(player.getView().failed).toBe(false);
        vi.advanceTimersByTime(1);
        expect(player.getView()).toMatchObject({ failed: true, picture: false });
        expect(videos[player.getView().visible]).toBe(jumped);
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    // #1271 review: dragged across shots, the picture follows the playhead
    // at once; where the drag is let go is waited for as a click's jump.
    it("takes a press on the track that does not move as a click: the picture before stays till the one jumped to is there", () => {
      const { player, videos, store, seeked, close } = pool();
      const first = player.getView().visible;
      store.set({ dragging: true });
      store.set({ playhead: 1.5 });
      const jumped = videos[player.getView().front];
      expect(player.getView().visible).toBe(first);
      store.set({ dragging: false });
      expect(player.getView()).toMatchObject({ visible: first, picture: true });
      seeked(jumped);
      expect(videos[player.getView().visible]).toBe(jumped);
      close();
    });

    it("lets the picture follow once a press moves on, from the move", () => {
      const { player, store, close } = pool();
      const first = player.getView().visible;
      store.set({ dragging: true });
      store.set({ playhead: 1.3 });
      expect(player.getView().visible).toBe(first);
      store.set({ playhead: 1.5 });
      expect(player.getView().visible).toBe(player.getView().front);
      expect(player.getView().picture).toBe(true);
      close();
    });

    it("keeps the picture a drag was let go on when its shot is clicked before it got there", () => {
      const { player, videos, store, seeked, close } = pool();
      store.set({ dragging: true });
      store.set({ playhead: 1.3 });
      store.set({ playhead: 1.6 });
      const dragged = videos[player.getView().front];
      store.set({ dragging: false });
      store.set({ playhead: 1.8 });
      expect(videos[player.getView().front]).toBe(dragged);
      expect(videos[player.getView().visible]).toBe(dragged);
      expect(player.getView().picture).toBe(true);
      seeked(dragged);
      expect(player.getView()).toMatchObject({ picture: true, failed: false });
      close();
    });

    it("follows a drag across shots at once, and says no failure however long the drag goes on", () => {
      vi.useFakeTimers();
      try {
        const { player, store, close } = pool();
        player.setWait(1000);
        store.set({ dragging: true });
        store.set({ playhead: 0.5 }); // the press, in the shot on screen
        for (let step = 0; step < 6; step++) {
          store.set({ playhead: 1.1 + step * 0.1 });
          expect(player.getView().visible).toBe(player.getView().front);
          vi.advanceTimersByTime(300);
        }
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("waits for where a drag is let go, the picture staying on screen, and says the shot failed if it never comes", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        player.setWait(1000);
        store.set({ dragging: true });
        store.set({ playhead: 1.3 });
        store.set({ playhead: 1.6 });
        const dragged = videos[player.getView().front];
        store.set({ dragging: false });
        vi.advanceTimersByTime(999);
        expect(videos[player.getView().visible]).toBe(dragged);
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        vi.advanceTimersByTime(1);
        expect(player.getView()).toMatchObject({ failed: true, picture: false });
        // Its frame there comes at last: the shot shows.
        seeked(dragged);
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("lets a drag let go where the picture has its frame show it, with no wait", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        player.setWait(1000);
        store.set({ dragging: true });
        store.set({ playhead: 1.6 });
        seeked(videos[player.getView().front]);
        store.set({ dragging: false });
        vi.advanceTimersByTime(2000);
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    // #1271 review: playing, the picture kept through a jump does not go on
    // taking the network from the one jumped to. loading says which videos
    // still download.
    const loading = (...videos: HTMLMediaElement[]) => network((element) => videos.includes(element));
    const paint = () => vi.advanceTimersByTime(40);

    it("playing, holds a still of the picture before in its place, and lets its download go at once", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        const first = videos[player.getView().visible];
        loading(first);
        vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(1280);
        vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(720);
        const drawImage = vi.fn();
        const canvas = document.createElement("canvas");
        Object.defineProperty(canvas, "getContext", { value: () => ({ drawImage }) });
        const detach = player.attachStill(canvas);
        player.play();
        store.set({ playhead: 2.5 });
        const third = videos[player.getView().front];
        expect(drawImage).toHaveBeenCalledWith(first, 0, 0, 1280, 720);
        expect(player.getView()).toMatchObject({ still: true, visible: -1, picture: true });
        paint();
        expect(first).not.toHaveAttribute("src");
        expect(player.getView()).toMatchObject({ still: true, front: videos.indexOf(third) });
        load(third);
        seeked(third);
        expect(player.getView()).toMatchObject({ still: false, visible: videos.indexOf(third), picture: true });
        expect(canvas.width).toBe(0);
        detach();
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("playing without a still, lets the held picture's download go once the one jumped to shows", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        const first = videos[player.getView().visible];
        loading(first);
        player.play();
        store.set({ playhead: 2.5 });
        const third = videos[player.getView().front];
        expect(player.getView().visible).toBe(videos.indexOf(first));
        paint();
        expect(first).toHaveAttribute("src");
        load(third);
        seeked(third);
        paint();
        expect(first).not.toHaveAttribute("src");
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("paused, keeps the picture before and its download through a jump, for a quick return to it", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        const first = videos[player.getView().visible];
        loading(first);
        const canvas = document.createElement("canvas");
        Object.defineProperty(canvas, "getContext", { value: () => ({ drawImage: vi.fn() }) });
        player.attachStill(canvas);
        store.set({ playhead: 2.5 });
        expect(player.getView()).toMatchObject({ still: false, visible: videos.indexOf(first) });
        const third = videos[player.getView().front];
        load(third);
        seeked(third);
        paint();
        expect(first).toHaveAttribute("src");
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    // Paused right after a jump made playing, before its picture is shown:
    // the frame wanted is where the song stopped, not where it was clicked.
    it("shows a jump's picture paused before it landed, at where the song stopped, with no failure", () => {
      const { restore } = frames();
      vi.useFakeTimers();
      try {
        const { player, videos, audio, store, seeked, close } = pool();
        player.setWait(1000);
        player.play();
        const first = player.getView().visible;
        store.set({ playhead: 1.1 });
        const jumped = videos[player.getView().front];
        seeked(jumped);
        Object.defineProperty(jumped, "currentTime", { configurable: true, get: () => 10.5 });
        audio.currentTime = 1.5;
        expect(player.getView().visible).toBe(first);
        // Its frame there is in: it shows at once.
        player.pause();
        expect(videos[player.getView().visible]).toBe(jumped);
        vi.advanceTimersByTime(2000);
        expect(player.getView()).toMatchObject({ failed: false, picture: true, playing: false });
        close();
      } finally {
        vi.useRealTimers();
        restore();
      }
    });

    it("lays the next shot when paused after the song went into it, a jump's picture not landed yet", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, audio, store, seeked, close } = pool();
        player.setWait(1000);
        player.play();
        store.set({ playhead: 1.9 });
        audio.currentTime = 2.05;
        player.pause();
        const third = videos[player.getView().front];
        expect(third.getAttribute("src")).toMatch(/\/asset-2\/proxy/);
        expect(third.currentTime).toBeCloseTo(20.05);
        load(third);
        seeked(third);
        expect(videos[player.getView().visible]).toBe(third);
        vi.advanceTimersByTime(2000);
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("sends a jump's picture to where the song stopped when paused away from it, and waits for it there", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, audio, store, seeked, close } = pool();
        player.setWait(1000);
        player.play();
        store.set({ playhead: 1.1 });
        const jumped = videos[player.getView().front];
        audio.currentTime = 1.5;
        player.pause();
        expect(jumped.currentTime).toBeCloseTo(10.5);
        seeked(jumped);
        expect(videos[player.getView().visible]).toBe(jumped);
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the picture held on screen when its own shot is clicked again before the jump is done", () => {
      const { player, videos, store, seeked, close } = pool();
      const first = videos[player.getView().visible];
      store.set({ playhead: 1.5 });
      store.set({ playhead: 0.5 });
      expect(videos[player.getView().front]).toBe(first);
      expect(videos[player.getView().visible]).toBe(first);
      expect(player.getView().picture).toBe(true);
      seeked(first);
      expect(player.getView()).toMatchObject({ picture: true, failed: false });
      close();
    });

    it("on 刷新 through a jump, shows the shot in front loading again rather than the one held", () => {
      const { player, store, close } = pool();
      store.set({ playhead: 1.5 });
      expect(player.getView().visible).not.toBe(player.getView().front);
      store.set({ reloads: store.get().reloads + 1 });
      const view = player.getView();
      expect(view).toMatchObject({ visible: view.front, picture: false, failed: false });
      close();
    });

    it("leaves a shot jumped to after another alone when the other's seek ends late", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        player.setWait(1000);
        const first = player.getView().visible;
        store.set({ playhead: 1.5 });
        const second = videos[player.getView().front];
        vi.advanceTimersByTime(600);
        store.set({ playhead: 2.5 });
        const third = videos[player.getView().front];
        seeked(second);
        vi.advanceTimersByTime(600);
        expect(player.getView()).toMatchObject({ visible: first, failed: false, picture: true });
        load(third);
        seeked(third);
        expect(videos[player.getView().visible]).toBe(third);
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("shows the shot again on 重试 at the playhead, after its seek failed to end", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        player.setWait(1000);
        store.set({ playhead: 1.5 });
        const jumped = videos[player.getView().front];
        vi.advanceTimersByTime(1000);
        expect(player.getView().failed).toBe(true);
        player.retryPicture();
        expect(jumped.getAttribute("src")).toMatch(/\?retry=1$/);
        expect(jumped.currentTime).toBe(10.5);
        load(jumped);
        seeked(jumped);
        expect(videos[player.getView().visible]).toBe(jumped);
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not say a shot failed while the network is down, its seek not ended, nor keep another shot's picture", () => {
      vi.useFakeTimers();
      try {
        const { player, store, close } = pool();
        player.setWait(1000);
        player.setOffline(true);
        store.set({ playhead: 1.5 });
        vi.advanceTimersByTime(2000);
        const view = player.getView();
        expect(view).toMatchObject({ failed: false, picture: false, visible: view.front });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("shows a shot jumped to while playing once its frame comes late, at the song's time, and plays on with the song", async () => {
      const { tell, restore } = frames();
      try {
        const { player, videos, audio, store, seeked, close } = pool();
        player.play();
        const first = player.getView().visible;
        store.set({ playhead: 1.5 });
        const jumped = videos[player.getView().front];
        expect(player.getView().visible).toBe(first);
        // The in point it showed is not the shot's frame; one the song has
        // gone past since the click, played on from where it was sent, is.
        tell(jumped, 10);
        expect(player.getView().visible).toBe(first);
        seeked(jumped);
        tell(jumped, 10.75);
        expect(videos[player.getView().visible]).toBe(jumped);
        expect(player.getView()).toMatchObject({ failed: false, picture: true, playing: true });
        audio.currentTime = 1.9;
        await new Promise((done) => requestAnimationFrame(done));
        expect(jumped.currentTime).toBeCloseTo(10.9);
        expect(videos[player.getView().visible]).toBe(jumped);
        close();
      } finally {
        restore();
      }
    });

    // A hidden <video> may tell no frame at all, and the fallback's timer
    // may run late (a busy page, a tab in the background): by then the
    // picture has played on with the song, well past where it was sent.
    it("shows a shot jumped to while playing when the fallback runs late, its picture gone on with the song", () => {
      const { restore } = frames();
      vi.useFakeTimers();
      try {
        const { player, videos, audio, store, seeked, close } = pool();
        player.play();
        const first = player.getView().visible;
        store.set({ playhead: 1.1 });
        const jumped = videos[player.getView().front];
        seeked(jumped);
        expect(player.getView().visible).toBe(first);
        // Before the fallback runs, the song and the picture are 0.6 s on.
        Object.defineProperty(jumped, "currentTime", { configurable: true, get: () => 10.7 });
        audio.currentTime = 1.7;
        vi.advanceTimersToNextFrame();
        expect(store.get().playhead).toBeCloseTo(1.7);
        expect(player.getView().visible).toBe(first);
        vi.advanceTimersByTime(100);
        expect(videos[player.getView().visible]).toBe(jumped);
        expect(player.getView()).toMatchObject({ failed: false, picture: true, playing: true });
        close();
      } finally {
        vi.useRealTimers();
        restore();
      }
    });
  });

  it("keeps a decoded foreground proxy through a quick paused return while it is still loading (#952)", () => {
    const { player, videos, store, close } = previewPool([1, 1, 2, 2]);
    const original = videos[player.getView().front];
    load(original);
    network((element) => element === original);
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
      network((element) => element === next && loading);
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
    const { player, videos, audio, store, close } = previewPool([1, 1, 1, 1]);
    const hasFirstProxy = () => videos.some((video) => video.src.endsWith("/asset-0/proxy"));

    // Played from the third shot: the first is in the part, but not to come.
    store.set({ playhead: 2 });
    player.play();
    songAt(audio, 2.1);
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    expect(player.getView().playing).toBe(true);
    expect(hasFirstProxy()).toBe(false);

    player.pause();

    expect(hasFirstProxy()).toBe(true);
    close();
  });

  describe("while the film plays", () => {
    const film = (parts: number[], overrides?: Parameters<typeof previewPool>[1]) => {
      const pool = previewPool(parts, overrides);
      const pictureOf = (index: number) =>
        pool.videos.find((video) => video.getAttribute("src")?.endsWith(`/asset-${index}/proxy`));
      const loadShot = (index: number) => load(found(pictureOf(index), `shot ${index}`));
      return { ...pool, pictureOf, loadShot };
    };

    it("loads the two shots after the next, across parts, one at a time and after the front and the next", () => {
      const { player, pictureOf, loadShot, close } = film([1, 1, 2, 2, 2, 2]);
      player.play();
      loadShot(0);
      expect(pictureOf(2)).toBeUndefined();
      loadShot(1);
      expect(pictureOf(2)).toBeDefined();
      expect(pictureOf(3)).toBeUndefined();
      loadShot(2);
      expect(pictureOf(3)).toBeDefined();
      loadShot(3);
      expect(pictureOf(4)).toBeUndefined();
      close();
    });

    it("loads a shot with a transition from where it comes in, and never sends its picture elsewhere before", () => {
      const long = { from: 2, to: 3, speed: 1, sourceDuration: 8 };
      const dissolve = { ...long, transition: { kind: "dissolve", duration: 0.4 } } as const;
      const seeks = watchTimes();
      const { player, audio, videos, pictureOf, loadShot, close } = film(
        [1, 1, 1, 1],
        [long, long, dissolve, { ...dissolve, from: 0.1, to: 1.1 }],
      );
      player.play();
      for (const shot of [0, 1, 2, 3]) loadShot(shot);
      const [third, fourth] = [2, 3].map((shot) => found(pictureOf(shot), `shot ${shot}`));
      expect(seeks(third)).toEqual([expect.closeTo(1.8)]);
      // Nothing is that early in its video.
      expect(seeks(fourth)).toEqual([0]);
      for (const t of [0.5, 1.01, 1.5, 1.79]) songAt(audio, t);
      expect(videos[player.getView().next]).toBe(third);
      expect(seeks(third)).toHaveLength(1);
      songAt(audio, 1.81);
      expect(third.style.visibility).toBe("visible");
      expect(playing.has(third)).toBe(true);
      close();
    });

    it("keeps one still loading as the shots before it turn, and turns to it without loading it again", () => {
      const { player, audio, videos, pictureOf, loadShot, close } = film([1, 1, 1, 1, 1, 1]);
      network((element) => element === pictureOf(3) && !loaded.get(element));
      player.play();
      for (const shot of [0, 1, 2]) loadShot(shot);
      const slow = found(pictureOf(3), "shot 3");
      const sources = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
      songAt(audio, 1.1);
      expect(pictureOf(3)).toBe(slow);
      songAt(audio, 2.1);
      expect(videos[player.getView().next]).toBe(slow);
      load(slow);
      songAt(audio, 3.1);
      expect(videos[player.getView().front]).toBe(slow);
      expect(player.getView().picture).toBe(true);
      expect(sources.mock.contexts).not.toContain(slow);
      close();
    });

    it("never takes the picture of a shot in use or to come, however long the film", () => {
      const count = 14;
      const { player, audio, videos, pictureOf, close } = film(Array.from({ length: count }, () => 1));
      forgetOnNewSource();
      player.play();
      for (let shot = 0; shot < count; shot++) {
        songAt(audio, shot + 0.1);
        for (let turn = 0; turn < 4; turn++) videos.forEach((video) => video.getAttribute("src") && load(video));
        expect(videos[player.getView().front]).toBe(pictureOf(shot));
        for (const to of [1, 2, 3]) if (shot + to < count) expect(pictureOf(shot + to)).toBeDefined();
      }
      close();
    });

    it("leaves the network to the front and the next while either still loads", () => {
      const { player, videos, pictureOf, close } = film([1, 1, 1, 1]);
      let slow = true;
      network((element) => slow && element === pictureOf(1));
      player.play();
      load(videos[player.getView().front]);
      const next = videos[player.getView().next];
      // A first frame, and no more than that yet.
      loaded.set(next, HTMLMediaElement.HAVE_CURRENT_DATA);
      next.dispatchEvent(new Event("loadeddata"));
      expect(pictureOf(2)).toBeUndefined();
      slow = false;
      next.dispatchEvent(new Event("suspend"));
      expect(pictureOf(2)).toBeDefined();
      close();
    });

    it("lets one still loading go on a jump past it, and passes over one whose proxy is not made", () => {
      const { player, assets, store, pictureOf, loadShot, close } = film([1, 1, 1, 1, 1, 1, 1, 1]);
      player.setProxies(assets.map((asset, i) => (i === 2 ? { ...asset, proxy: "pending" as const } : asset)));
      network((element) => !loaded.get(element));
      player.play();
      loadShot(0);
      loadShot(1);
      expect(pictureOf(2)).toBeUndefined();
      expect(pictureOf(3)).toBeDefined();
      store.set({ playhead: 6.5 });
      expect(pictureOf(3)).toBeUndefined();
      close();
    });
  });

  it("does not warm the previous part when the song crosses a part boundary before pausing (#955)", () => {
    const { player, videos, audio, store, close } = previewPool([1, 1, 1, 1, 1, 2]);

    player.play();
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    // The clock advanced without a timeupdate or animation frame yet.
    audio.currentTime = 5;
    player.pause();

    expect(store.get().activePart).toBe(2);
    for (const shot of [3, 4]) expect(videos.some((video) => video.src.endsWith(`/asset-${shot}/proxy`))).toBe(false);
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
    forgetOnNewSource();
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

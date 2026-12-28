import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { usePlayer } from "./player";
import { AudioFixture, audios } from "./testAudio";
import { track } from "./testTracks";

const storageKey = "test.player";
// The NAS decodes d while it plays, so that its stream cannot seek.
const tracks = new Map(
  ["a", "b", "c", "d"].map((id) => [id, track(id, { durationMs: 200_000, transcode: id === "d" })]),
);
const actions = new Map<MediaSessionAction, MediaSessionActionHandler>();

beforeEach(() => {
  audios.length = 0;
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("Audio", AudioFixture);
  vi.stubGlobal(
    "MediaMetadata",
    class {
      constructor(readonly fields: MediaMetadataInit) {}
    },
  );
  vi.stubGlobal("navigator", {
    mediaSession: {
      setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
        if (handler) actions.set(action, handler);
        else actions.delete(action);
      },
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mountPlayer(saved?: object, initialProps = {}) {
  if (saved) localStorage.setItem(storageKey, JSON.stringify(saved));
  const options = { storageKey, tracks, ready: true, onPlayed: vi.fn(), onError: vi.fn() };
  const { result, rerender, unmount } = renderHook((props: object) => usePlayer({ ...options, ...props }), {
    initialProps,
  });
  return {
    ...options,
    audio: audios.at(-1)!,
    player: () => result.current,
    play: (ids = ["a", "b", "c", "d"], at = 0) => act(() => result.current.play(ids, at)),
    seek: (seconds: number) => act(() => result.current.seek(seconds)),
    rerender,
    unmount,
  };
}
const press = (action: MediaSessionAction) => act(() => actions.get(action)!({ action }));
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const savedPlayer = () => JSON.parse(localStorage.getItem(storageKey)!);
const leavePage = () => act(() => window.dispatchEvent(new Event("pagehide")));

describe("playing", () => {
  it("treats media keys as commands, not toggles", () => {
    const { audio, player, play } = mountPlayer();
    play();
    press("play");
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(audio.paused).toBe(false);
    press("pause");
    press("pause");
    expect(audio.paused).toBe(true);
    expect(player().playing).toBe(false);
    press("play");
    expect(audio.play).toHaveBeenCalledTimes(2);
    act(() => player().toggle());
    expect(audio.paused).toBe(true);
    act(() => player().toggle());
    expect(audio.paused).toBe(false);
    press("nexttrack");
    expect(player().current?.id).toBe("b");
    for (let twice = 0; twice < 2; twice++) press("previoustrack");
    expect(player().current?.id).toBe("a");
    act(() => actions.get("seekto")!({ action: "seekto", seekTime: 30 }));
    expect(audio.currentTime).toBe(30);
  });

  it("is silent on a song of the queue that the library no longer has", () => {
    const { audio, player, play } = mountPlayer();
    play(["a", "gone"]);
    press("nexttrack");
    expect(player()).toMatchObject({ index: 1, playing: false });
    expect(audio.paused).toBe(true);
    expect(audio.src).toBe("");
  });

  it("tells when the browser waits for the song's data or stops the sound", () => {
    const { audio, player, play } = mountPlayer();
    play();
    audio.fire("waiting");
    expect(player().loading).toBe(true);
    audio.fire("playing");
    expect(player()).toMatchObject({ loading: false, playing: true });
    act(() => audio.pause());
    expect(player().playing).toBe(false);
  });

  // The library no longer has the second song.
  it.each([
    { queue: ["a", "gone", "b"], repeat: "off", from: 0, to: 2, playing: true },
    { queue: ["a", "gone", "b"], repeat: "off", from: 2, to: 2, playing: false },
    { queue: ["a", "gone", "d"], repeat: "off", from: 2, to: 2, playing: false },
    { queue: ["a", "gone", "b"], repeat: "all", from: 2, to: 0, playing: true },
    { queue: ["a", "gone", "b"], repeat: "one", from: 0, to: 0, playing: true },
  ])("with repeat $repeat goes from song $from of $queue to $to at its end", (row) => {
    const { queue, repeat, from, to, playing } = row;
    const { audio, player, play } = mountPlayer({ queue: [], index: -1, repeat });
    play(queue, from);
    audio.playTo(200);
    audio.fire("ended");
    expect(player()).toMatchObject({ index: to, playing });
    expect(player().time.get().position).toBe(0);
    expect(audio.play).toHaveBeenCalledTimes(playing ? 2 : 1);
  });

  it("counts a song once, after ten seconds heard or at its end", () => {
    const { audio, onPlayed, play, seek } = mountPlayer();
    play();
    for (let second = 1; second <= 9; second++) audio.playTo(second);
    seek(100);
    expect(onPlayed).not.toHaveBeenCalled();
    for (let second = 101; second <= 130; second++) audio.playTo(second);
    audio.fire("ended");
    expect(onPlayed.mock.calls).toEqual([["a"]]);
    audio.fire("ended");
    expect(onPlayed.mock.calls).toEqual([["a"], ["b"]]);
  });

  it("lets go of a decoded stream 30 s after a pause and plays on from the place chosen since", () => {
    const { audio, player, play, seek } = mountPlayer();
    play(["d"]);
    seek(60);
    expect(audio.src).toMatch(/\/d\/stream\?start=60\.000$/);
    expect(audio.play).toHaveBeenCalledTimes(2);
    audio.playTo(5);
    expect(player().time.get().position).toBe(65);
    press("pause");
    wait(29_999);
    expect(audio.src).not.toBe("");
    wait(1);
    expect(audio.src).toBe("");
    expect(player().time.get().position).toBe(65);
    seek(25);
    press("pause");
    expect(audio.src).toBe("");
    press("play");
    expect(audio.src).toMatch(/\/d\/stream\?start=25\.000$/);
    expect(audio.play).toHaveBeenCalledTimes(3);
  });

  it("plays on but starts nothing while its library is being replaced", () => {
    const { audio, player, play, seek, rerender } = mountPlayer();
    play();
    rerender({ admissionBlocked: true });
    play(["b"]);
    seek(50);
    act(() => player().next());
    act(() => player().jump(1));
    act(() => player().remove(0));
    expect(player().queue).toEqual(["a", "b", "c", "d"]);
    expect(player().current?.id).toBe("a");
    expect(audio.currentTime).toBe(0);
    expect(audio.paused).toBe(false);
    press("pause");
    press("play");
    expect(audio.paused).toBe(true);
  });

  it("stops the sound, its timers and the system's media panel when the window closes", () => {
    const { audio, play, unmount } = mountPlayer();
    play();
    expect(navigator.mediaSession.metadata).toMatchObject({ fields: { title: "a" } });
    expect(navigator.mediaSession.playbackState).toBe("playing");
    audio.fire("error");
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(audio.paused).toBe(true);
    expect(audio.src).toBe("");
    expect(actions.size).toBe(0);
    expect(navigator.mediaSession).toMatchObject({ metadata: null, playbackState: "none" });
  });
});

describe("a song that cannot play", () => {
  it("is skipped after a moment, but three in a row stop the music until the next choice", async () => {
    const { audio, player, play, onError } = mountPlayer();
    // The browser also rejects the play it was asked for.
    audio.play.mockRejectedValueOnce(new DOMException("Unsupported source", "NotSupportedError"));
    play();
    await act(async () => undefined);
    audio.fire("error");
    wait(1199);
    expect(player().index).toBe(0);
    wait(1);
    expect(player().index).toBe(1);
    audio.fire("error");
    wait(1200);
    audio.fire("error");
    wait(1200);
    expect(player()).toMatchObject({ index: 2, playing: false });
    expect(onError).toHaveBeenCalledTimes(3);
    play();
    audio.fire("error");
    wait(1200);
    expect(player().index).toBe(1);
  });

  it("no longer counts once a later song really plays", () => {
    const { audio, player, play } = mountPlayer();
    play();
    audio.fire("error");
    wait(1200);
    audio.fire("error");
    wait(1200);
    audio.fire("playing");
    audio.fire("error");
    wait(1200);
    expect(player().index).toBe(3);
  });

  it.each([
    { action: "pause", index: 0 },
    { action: "nexttrack", index: 1 },
  ] as const)("is not skipped after $action during that moment", ({ action, index }) => {
    const { audio, player, play } = mountPlayer();
    play();
    audio.fire("error");
    press(action);
    wait(1200);
    expect(player().index).toBe(index);
  });

  it("is still skipped when an earlier choice of it reports late that it was given up", async () => {
    const { audio, player, play } = mountPlayer();
    let giveUp: (reason: Error) => void = () => {};
    audio.play.mockReturnValueOnce(new Promise<void>((_, reject) => (giveUp = reject)));
    play();
    play();
    await act(async () => giveUp(new Error("old load")));
    audio.fire("error");
    wait(1200);
    expect(player().index).toBe(1);
  });
});

describe("a saved player", () => {
  it.each(["a", "d"])("comes back paused where song %s was after the page was reloaded", (id) => {
    const live = mountPlayer();
    live.play([id]);
    // Nothing tells the page that the power is about to go.
    expect(savedPlayer().queue).toEqual([id]);
    live.seek(60);
    live.audio.playTo(id === "a" ? 90 : 30);
    leavePage();
    const checkpoint = savedPlayer();
    expect(live.audio.paused).toBe(false);
    live.unmount();

    const { audio, player } = mountPlayer(checkpoint);
    // A second reload before the song has loaded keeps the place too.
    leavePage();
    expect(savedPlayer().position).toBe(90);
    audio.fire("loadedmetadata");
    if (id === "a") expect(audio.currentTime).toBe(90);
    else expect(audio.src).toMatch(/\/d\/stream\?start=90\.000$/);
    expect(player().time.get().position).toBe(90);
    expect(audio.play).not.toHaveBeenCalled();
  });

  it.each([
    ["seek", 45],
    ["previous", 0],
  ] as const)("keeps a %s made before the song has loaded", (action, position) => {
    const { audio, player } = mountPlayer({ queue: ["a"], index: 0, position: 40 });
    act(() => player()[action](45));
    audio.fire("loadedmetadata");
    expect(audio.currentTime).toBe(position);
  });

  it("drops a song the library lost once all of it is read, and starts the next one from its beginning", () => {
    const saved = { queue: ["gone", "a"], index: 0, position: 90 };
    const { player, rerender } = mountPlayer(saved, { restoreReady: false });
    expect(player().queue).toEqual(["gone", "a"]);
    rerender({ restoreReady: true });
    expect(player()).toMatchObject({ queue: ["a"], index: 0 });
    expect(player().time.get().position).toBe(0);
  });

  it("is given up while the browser stores nothing, and the music plays on", () => {
    // Every use of blocked storage throws.
    vi.stubGlobal("localStorage", undefined);
    const { player, play } = mountPlayer();
    play();
    expect(player().playing).toBe(true);
  });

  const repeated = ["a", "b", "a", "c"];

  it("finds the playing one of two equal songs again after shuffle, reload and shuffle off", () => {
    const live = mountPlayer();
    live.play(repeated, 2);
    act(() => live.player().toggleShuffle());
    expect(live.player()).toMatchObject({ index: 0, shuffle: true });
    live.unmount();
    const { player } = mountPlayer(savedPlayer());
    act(() => player().toggleShuffle());
    expect(player()).toMatchObject({ queue: repeated, index: 2, shuffle: false });
  });

  // Saves from before originalPositions find the song by its ID.
  it.each([
    { originalPositions: undefined, index: 0 },
    { originalPositions: [2, 2, 0, 1], index: 0 },
    { originalPositions: [2, 3, 0, 1], index: 2 },
  ])("restores the order before shuffle from $originalPositions", ({ originalPositions, index }) => {
    const { player } = mountPlayer({
      original: repeated,
      queue: ["a", "c", "a", "b"],
      originalPositions,
      index: 0,
      shuffle: true,
    });
    act(() => player().toggleShuffle());
    expect(player()).toMatchObject({ queue: repeated, index });
  });
});

describe("the queue", () => {
  const shuffledQueue = {
    original: ["a", "b", "a", "c"],
    queue: ["a", "c", "a", "b"],
    originalPositions: [2, 3, 0, 1],
    index: 0,
    shuffle: true,
  };

  it("takes, moves and drops songs without losing the order before shuffle", () => {
    const { player } = mountPlayer(shuffledQueue);
    act(() => player().playNext(["d"]));
    act(() => player().enqueue(["c"]));
    const { queue, queueTraversal } = player();
    expect(queue).toEqual(["a", "d", "c", "a", "b", "c"]);
    act(() => player().move(5, 1, queue, queueTraversal));
    expect(player().queue).toEqual(["a", "c", "d", "c", "a", "b"]);
    // A drag that began before the queue changed moves nothing.
    act(() => player().move(5, 1, queue, queueTraversal));
    act(() => player().remove(4));
    expect(player().queue).toEqual(["a", "c", "d", "c", "b"]);
    act(() => player().toggleShuffle());
    expect(player()).toMatchObject({ queue: ["b", "a", "c", "d", "c"], index: 1 });
  });

  it("does not move a song that started to play while it was dragged", () => {
    const { player, play } = mountPlayer();
    play();
    const { queue, queueTraversal } = player();
    press("nexttrack");
    act(() => player().move(1, 4, queue, queueTraversal));
    expect(player().queue).toEqual(["a", "b", "c", "d"]);
  });

  it("moves a song down and clears the rest in a queue that is not shuffled", () => {
    const { player, play } = mountPlayer();
    play();
    act(() => player().move(1, 3, player().queue, player().queueTraversal));
    expect(player().queue).toEqual(["a", "c", "b", "d"]);
    act(() => player().clearUpcoming());
    expect(player().queue).toEqual(["a"]);
  });

  it("keeps only the current song when the rest is cleared, also after shuffle off", () => {
    const { player } = mountPlayer(shuffledQueue);
    act(() => player().clearUpcoming());
    expect(player().queue).toEqual(["a"]);
    act(() => player().toggleShuffle());
    expect(player()).toMatchObject({ queue: ["a"], index: 0 });
  });

  it("plays the next song when the current one is removed, and stops with the last", () => {
    const { audio, player, play } = mountPlayer();
    play(["a", "b"]);
    act(() => player().remove(0));
    expect(player().current?.id).toBe("b");
    expect(audio.src).toMatch(/\/b\/stream$/);
    expect(audio.paused).toBe(false);
    act(() => player().remove(0));
    expect(player()).toMatchObject({ queue: [], index: -1, playing: false });
    expect(audio.src).toBe("");
  });
});

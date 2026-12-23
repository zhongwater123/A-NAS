import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { usePlayer } from "./player";
import { track } from "./testTracks";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

// play means the element is no longer paused. Only playing confirms it could
// decode the file. The two events can be separated by a failure instead.
function mountPlayer() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const actions = new Map<MediaSessionAction, MediaSessionActionHandler>();
  vi.stubGlobal("navigator", {
    mediaSession: {
      setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
        if (handler) actions.set(action, handler);
        else actions.delete(action);
      },
    },
  });
  const audio = new Audio();
  vi.stubGlobal("Audio", function () {
    return audio;
  });
  let paused = true;
  const started = vi.fn(() => Promise.resolve());
  vi.spyOn(audio, "paused", "get").mockImplementation(() => paused);
  vi.spyOn(audio, "play").mockImplementation(() => {
    paused = false;
    audio.dispatchEvent(new Event("play"));
    return started();
  });
  vi.spyOn(audio, "pause").mockImplementation(() => {
    paused = true;
    audio.dispatchEvent(new Event("pause"));
  });
  vi.spyOn(audio, "load").mockImplementation(() => {});
  const ids = ["a", "b", "c", "d"];
  const tracks = new Map(ids.map((id) => [id, track(id, { transcode: id === "d" })]));
  const onError = vi.fn();
  const { result, unmount } = renderHook(() =>
    usePlayer({ storageKey: "test.player", ready: true, tracks, onError, onPlayed: vi.fn() }),
  );
  const key = (action: MediaSessionAction) => act(() => actions.get(action)!({ action }));
  const fire = (event: string) =>
    act(() => {
      audio.dispatchEvent(new Event(event));
    });
  const wait = (ms = 1200) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  const play = (index = 0) => act(() => result.current.play(ids, index));
  return { audio, started, play, key, fire, wait, result, onError, unmount };
}

describe("music playback intent", () => {
  it("keeps the queue append action stable across volume changes and reads the latest queue", () => {
    const { result, play, audio } = mountPlayer();
    play();
    const enqueue = result.current.enqueue;
    act(() => result.current.setVolume(0.35));
    expect(result.current.enqueue).toBe(enqueue);
    act(() => result.current.toggleMute());
    expect(result.current.enqueue).toBe(enqueue);
    expect(result.current.queue).toEqual(["a", "b", "c", "d"]);
    act(() => result.current.remove(1));
    expect(result.current.enqueue).toBe(enqueue);
    act(() => enqueue(["b", "b"]));
    expect(result.current.queue).toEqual(["a", "c", "d", "b", "b"]);
    expect(result.current.index).toBe(0);
    expect(audio.play).toHaveBeenCalledOnce();
  });

  it("treats media play and pause as commands, not toggles", () => {
    const { audio, play, key, fire, result } = mountPlayer();
    play();
    key("play");
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(audio.paused).toBe(false);
    key("pause");
    key("pause");
    fire("playing");
    fire("ended");
    expect(result.current.index).toBe(0);
    expect(result.current.playing).toBe(false);
    expect(audio.paused).toBe(true);
    key("play");
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(audio.paused).toBe(false);
    fire("playing");
    fire("pause");
    expect(result.current.playing).toBe(true);
  });

  it.each([false, true])("cancels a delayed skip on pause, even if already paused: %s", (paused) => {
    const { audio, play, key, fire, wait, result } = mountPlayer();
    play();
    fire("error");
    if (paused) act(() => audio.pause());
    key("pause");
    wait();
    expect(result.current.current?.id).toBe("a");
    expect(audio.play).toHaveBeenCalledTimes(1);
    key("play");
    wait();
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(result.current.current?.id).toBe("a");
  });

  it.each(["before", "after"])("skips when play rejects %s error but stops at three failed starts", async (order) => {
    const { audio, started, play, fire, wait, result, onError } = mountPlayer();
    started.mockRejectedValueOnce(new DOMException("Unsupported source", "NotSupportedError"));
    play();
    await act(async () => {
      if (order === "before") await Promise.resolve();
      audio.dispatchEvent(new Event("error"));
    });
    wait(1199);
    expect(result.current.index).toBe(0);
    wait(1);
    expect(result.current.index).toBe(1);
    fire("error");
    wait();
    expect(result.current.index).toBe(2);
    fire("error");
    wait();
    expect(onError).toHaveBeenCalledTimes(3);
    expect(audio.play).toHaveBeenCalledTimes(3);
    expect(result.current.playing).toBe(false);
    act(() => result.current.toggle());
    expect(result.current.current?.id).toBe("c");
    expect(audio.play).toHaveBeenCalledTimes(4);
  });

  it("keeps a denied play paused and lets the listener try again", async () => {
    const { audio, play, key, fire, wait, result } = mountPlayer();
    vi.mocked(audio.play).mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"));
    play();
    expect(result.current.playing).toBe(false);
    await act(async () => {
      await Promise.resolve();
    });
    wait();
    expect(result.current.index).toBe(0);
    key("play");
    fire("playing");
    expect(result.current.playing).toBe(true);
  });

  it("counts a failed source once and resets the streak once a later track really plays", () => {
    const { play, fire, wait, result, onError } = mountPlayer();
    play();
    fire("error");
    fire("error");
    wait();
    fire("error");
    wait();
    expect(result.current.index).toBe(2);
    fire("playing");
    fire("error");
    wait();
    expect(result.current.index).toBe(3);
    expect(onError).toHaveBeenCalledTimes(3);
  });

  it("ignores playing from a failed or superseded source", () => {
    const { audio, play, fire, wait, result } = mountPlayer();
    play();
    const previous = audio.src;
    fire("error");
    fire("playing");
    wait();
    vi.spyOn(audio, "currentSrc", "get").mockReturnValueOnce(previous);
    fire("playing");
    fire("error");
    wait();
    fire("error");
    wait();
    expect(result.current.index).toBe(2);
  });

  it("keeps the newer choice even if play rejects late for an earlier load of the same song", async () => {
    const { started, play, fire, wait, result } = mountPlayer();
    let reject!: (error: Error) => void;
    started.mockReturnValueOnce(
      new Promise<void>((_, fail) => {
        reject = fail;
      }),
    );
    play();
    play();
    await act(async () => reject(new Error("old load")));
    fire("error");
    wait();
    expect(result.current.index).toBe(1);
  });

  it("keeps a manual next over a stale error but still advances at the end", () => {
    const { audio, play, fire, key, wait, result, onError } = mountPlayer();
    play();
    const previous = audio.src;
    fire("error");
    key("nexttrack");
    vi.spyOn(audio, "currentSrc", "get").mockReturnValueOnce(previous);
    fire("error");
    wait();
    expect(result.current.index).toBe(1);
    expect(onError).toHaveBeenCalledTimes(1);
    fire("playing");
    fire("ended");
    expect(result.current.index).toBe(2);
  });

  it("does not repeat a failed song after clearing upcoming tracks or closing the player", () => {
    const { audio, play, fire, wait, result, unmount } = mountPlayer();
    play();
    act(() => result.current.cycleRepeat());
    fire("error");
    act(() => result.current.clearUpcoming());
    wait();
    expect(audio.play).toHaveBeenCalledTimes(1);
    play();
    fire("error");
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resumes a released decoded stream from the seek position", () => {
    const { audio, play, key, wait, result } = mountPlayer();
    play(3);
    act(() => result.current.seek(25));
    key("pause");
    wait(30_000);
    expect(audio.hasAttribute("src")).toBe(false);
    key("play");
    expect(audio.src).toMatch(/\/d\/stream\?start=25\.000$/);
    expect(audio.paused).toBe(false);
  });
});

it("goes on past a queued song the library no longer has", () => {
  const { play, fire, result } = mountPlayer();
  act(() => result.current.play(["a", "gone", "b"]));
  fire("playing");
  fire("ended");
  expect(result.current.index).toBe(2);
  fire("playing");
  fire("ended");
  expect(result.current.index).toBe(2);
  expect(result.current.playing).toBe(false);
  play();
  expect(result.current.index).toBe(0);
});

it("counts failures anew for a queue the person chooses", () => {
  const { play, fire, wait, result } = mountPlayer();
  play();
  for (let failed = 0; failed < 3; failed++) {
    fire("error");
    wait();
  }
  expect(result.current.index).toBe(2);
  play();
  fire("error");
  wait();
  expect(result.current.index).toBe(1);
});

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { usePlayer } from "./player";
import { track } from "./testTracks";

const audioInstances: AudioFixture[] = [];
class AudioFixture extends EventTarget {
  paused = true;
  currentTime = 0;
  src = "";
  play = vi.fn(async () => {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
  });
  pause = vi.fn(() => {
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  });
  load = () => undefined;
  getAttribute = (key: string) => (key === "src" ? this.src || null : null);
  removeAttribute = (key: string) => {
    if (key === "src") this.src = "";
  };
  constructor() {
    super();
    audioInstances.push(this);
  }
}
const handlers = new Map<MediaSessionAction, MediaSessionActionHandler>();
const descriptor = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
beforeEach(() => {
  audioInstances.length = 0;
  vi.stubGlobal("Audio", AudioFixture);
  localStorage.clear();
  handlers.clear();
  Object.defineProperty(navigator, "mediaSession", {
    configurable: true,
    value: {
      setActionHandler: (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
        if (handler) handlers.set(action, handler);
        else handlers.delete(action);
      },
    },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (descriptor) Object.defineProperty(navigator, "mediaSession", descriptor);
  else Reflect.deleteProperty(navigator, "mediaSession");
});
const send = (action: "play" | "pause") => {
  const handler = handlers.get(action);
  expect(handler).toBeDefined();
  act(() => handler?.({ action }));
};
function mounted(transcode: boolean, queue = ["song"], storageKey = "fixture.player.media-session") {
  localStorage.setItem(storageKey, JSON.stringify({ queue, index: 0, position: 63 }));
  const options = {
    storageKey,
    tracks: new Map(queue.map((id) => [id, track(id, { durationMs: 200_000, transcode })])),
    ready: true,
    onPlayed: vi.fn(),
    onError: vi.fn(),
  };
  return renderHook(() => usePlayer(options));
}

it("treats repeated system Play as play, never pause", () => {
  mounted(false);
  const [audio] = audioInstances;
  send("play");
  send("play");
  expect(audio.paused).toBe(false);
  expect(audio.play).toHaveBeenCalledTimes(1);
  expect(audio.pause).not.toHaveBeenCalled();
});

it("treats repeated system Pause as pause, never play", () => {
  const { result } = mounted(false);
  const [audio] = audioInstances;
  act(() => result.current.toggle());
  send("pause");
  send("pause");
  expect(audio.paused).toBe(true);
  expect(audio.play).toHaveBeenCalledTimes(1);
  expect(audio.pause).toHaveBeenCalledTimes(1);
});

it("does not reopen a released transcoded stream on system Pause", () => {
  const timers = vi.spyOn(window, "setTimeout");
  mounted(true);
  const [audio] = audioInstances;
  expect(audio.src).toContain("?start=63.000");
  const release = timers.mock.calls.findLast(([, delay]) => delay === 30_000)?.[0];
  expect(release).toBeDefined();
  act(() => release?.());
  expect(audio.src).toBe("");
  send("pause");
  expect(audio.src).toBe("");
  expect(audio.play).not.toHaveBeenCalled();
  send("play");
  expect(audio.src).toContain("?start=63.000");
  expect(audio.play).toHaveBeenCalledTimes(1);
});

it("system Pause cancels a pending play request even before the playing event", async () => {
  mounted(false);
  const [audio] = audioInstances;
  let abort = () => {};
  audio.play.mockImplementationOnce(
    () =>
      new Promise<void>((_resolve, reject) => {
        abort = () => reject(new DOMException("interrupted", "AbortError"));
      }),
  );
  send("play");
  expect(audio.paused).toBe(true);
  send("pause");
  send("pause");
  expect(audio.pause).toHaveBeenCalledTimes(1);
  expect(audio.play).toHaveBeenCalledTimes(1);
  await act(async () => abort());
  expect(audio.paused).toBe(true);
});

it("cancels the error skip when system Pause is pressed", () => {
  vi.useFakeTimers();
  try {
    const { result, unmount } = mounted(false, ["song", "next"]);
    const [audio] = audioInstances;
    send("play");
    act(() => audio.dispatchEvent(new Event("error")));
    send("pause");
    act(() => vi.advanceTimersByTime(1_300));
    expect(result.current.current?.id).toBe("song");
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(audio.paused).toBe(true);
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("clears the system track and playback state when the player closes", () => {
  vi.stubGlobal(
    "MediaMetadata",
    class {
      constructor(readonly fields: MediaMetadataInit) {}
    },
  );
  const { unmount } = mounted(false);
  expect(navigator.mediaSession.metadata).not.toBeNull();
  expect(navigator.mediaSession.playbackState).toBe("paused");
  unmount();
  expect(handlers.size).toBe(0);
  expect(audioInstances[0].src).toBe("");
  expect(navigator.mediaSession).toMatchObject({ metadata: null, playbackState: "none" });
});

it("does not let a retired player mutate or clear the newer media session", () => {
  vi.stubGlobal(
    "MediaMetadata",
    class {
      constructor(readonly fields: MediaMetadataInit) {}
    },
  );
  const older = mounted(false);
  const olderPlay = handlers.get("play");
  const newer = mounted(false, ["replacement"], "fixture.player.replacement");
  const metadata = navigator.mediaSession.metadata;
  const newerPlay = handlers.get("play");
  expect(newerPlay).not.toBe(olderPlay);
  act(() => olderPlay?.({ action: "play" }));
  expect(audioInstances[0].play).not.toHaveBeenCalled();
  act(() => older.result.current.toggle());
  expect(navigator.mediaSession.playbackState).toBe("paused");
  older.unmount();
  expect(navigator.mediaSession.metadata).toBe(metadata);
  expect(navigator.mediaSession.playbackState).toBe("paused");
  expect(handlers.get("play")).toBe(newerPlay);
  send("play");
  expect(audioInstances[1].play).toHaveBeenCalledOnce();
  newer.unmount();
  expect(handlers.size).toBe(0);
  expect(navigator.mediaSession).toMatchObject({ metadata: null, playbackState: "none" });
});

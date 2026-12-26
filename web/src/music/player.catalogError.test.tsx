import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { usePlayer } from "./player";
import { AudioFixture, audios } from "./testAudio";
import { track } from "./testTracks";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([true, false])("handles a loaded track failure after catalog omits it, successor available=%s", (successor) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  audios.length = 0;
  vi.stubGlobal("Audio", AudioFixture);
  const first = track("a");
  const second = track("b");
  const onError = vi.fn();
  const onPlayed = vi.fn();
  const view = renderHook(
    ({ tracks }) => usePlayer({ storageKey: "catalog-failure", ready: true, tracks, onError, onPlayed }),
    {
      initialProps: {
        tracks: new Map([
          ["a", first],
          ["b", second],
        ]),
      },
    },
  );
  act(() => view.result.current.play(["a", "b"]));
  const audio = audios[0];
  expect(audio.play).toHaveBeenCalledTimes(1);
  act(() => audio.dispatchEvent(new Event("waiting")));
  expect(view.result.current.loading).toBe(true);
  view.rerender({ tracks: successor ? new Map([["b", second]]) : new Map() });
  expect(audio.src).toContain("a");
  expect(view.result.current.index).toBe(0);
  act(() => audio.dispatchEvent(new Event("error")));
  expect(view.result.current.loading).toBe(false);
  act(() => vi.advanceTimersByTime(1200));
  if (successor) {
    expect(view.result.current.current?.id).toBe("b");
    expect(audio.play).toHaveBeenCalledTimes(2);
  } else {
    expect(view.result.current.playing).toBe(false);
    expect(audio.play).toHaveBeenCalledTimes(1);
  }
  expect(onPlayed).not.toHaveBeenCalled();
});

it("does not advance a paused omitted track when its source fails", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  audios.length = 0;
  vi.stubGlobal("Audio", AudioFixture);
  const first = track("a");
  const second = track("b");
  const onPlayed = vi.fn();
  const view = renderHook(
    ({ tracks }) => usePlayer({ storageKey: "catalog-failure", ready: true, tracks, onError: vi.fn(), onPlayed }),
    {
      initialProps: {
        tracks: new Map([
          ["a", first],
          ["b", second],
        ]),
      },
    },
  );
  act(() => view.result.current.play(["a", "b"]));
  const audio = audios[0];
  act(() => view.result.current.toggle());
  view.rerender({ tracks: new Map([["b", second]]) });
  act(() => audio.dispatchEvent(new Event("error")));
  act(() => vi.advanceTimersByTime(1200));
  expect(view.result.current.index).toBe(0);
  expect(view.result.current.playing).toBe(false);
  expect(audio.play).toHaveBeenCalledTimes(1);
  expect(onPlayed).not.toHaveBeenCalled();
});

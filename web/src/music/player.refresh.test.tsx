import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { usePlayer } from "./player";
import { AudioFixture, audios, playerKey, playerOptions } from "./testAudio";
import { track } from "./testTracks";

sizedScrollers();

beforeEach(() => {
  audios.length = 0;
  vi.stubGlobal("Audio", AudioFixture);
  localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it.each([false, true])("checkpoints current progress without pausing and cold-restores (transcode:%s)", (transcode) => {
  const settings = playerOptions(transcode);
  const live = renderHook(() => usePlayer(settings));
  act(() => live.result.current.play(["song"]));
  const audio = audios[0];
  if (transcode) act(() => live.result.current.seek(60));
  act(() => {
    audio.currentTime = transcode ? 30 : 90;
    audio.dispatchEvent(new Event("timeupdate"));
  });
  const pre = localStorage.getItem(playerKey)!;
  expect(JSON.parse(pre).position).toBe(0);
  expect(live.result.current.time.get().position).toBe(90);
  expect(audio.paused).toBe(false);
  act(() => window.dispatchEvent(new Event("pagehide")));
  const checkpointBeforeUnmount = localStorage.getItem(playerKey)!;
  expect(audio.paused).toBe(false);
  live.unmount();
  // Freeze the browser-exit checkpoint, not React's ordinary unmount save.
  localStorage.setItem(playerKey, checkpointBeforeUnmount);
  const cold = renderHook(() => usePlayer(settings));
  const fresh = audios[1];
  expect(cold.result.current.time.get().position).toBe(90);
  expect(fresh.play).not.toHaveBeenCalled();
  if (transcode) expect(new URL(fresh.src, "https://fixture.invalid").searchParams.get("start")).toBe("90.000");
  else {
    act(() => fresh.dispatchEvent(new Event("loadedmetadata")));
    expect(fresh.currentTime).toBe(90);
  }
});

it("continues the same cached page without replay or timeupdate storage writes", () => {
  const set = vi.spyOn(Storage.prototype, "setItem");
  const { result, unmount } = renderHook(() => usePlayer(playerOptions()));
  act(() => result.current.play(["song"]));
  const audio = audios[0];
  set.mockClear();
  act(() => {
    for (let i = 1; i <= 10; i++) {
      audio.currentTime = 89 + i / 10;
      audio.dispatchEvent(new Event("timeupdate"));
    }
  });
  expect(set).not.toHaveBeenCalled();
  act(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  expect(set).toHaveBeenCalledTimes(1);
  expect(audios).toHaveLength(1);
  expect(audio.play).toHaveBeenCalledTimes(1);
  expect(audio.paused).toBe(false);
  expect(result.current.time.get().position).toBe(90);
  unmount();
  set.mockClear();
  window.dispatchEvent(new Event("pagehide"));
  expect(set).not.toHaveBeenCalled();
});

it("keeps pending direct metadata progress and never carries a removed track's mark to the next one", () => {
  localStorage.setItem(playerKey, JSON.stringify({ queue: ["song", "other"], index: 0, position: 90 }));
  const { rerender, result } = renderHook(
    ({ ready, available }) => usePlayer({ ...playerOptions(), ready, tracks: available }),
    {
      initialProps: { ready: false, available: new Map([["other", track("other", { durationMs: 200_000 })]]) },
    },
  );
  window.dispatchEvent(new Event("pagehide"));
  expect(JSON.parse(localStorage.getItem(playerKey)!).position).toBe(90);
  rerender({ ready: true, available: new Map([["song", track("song", { durationMs: 200_000 })]]) });
  window.dispatchEvent(new Event("pagehide"));
  expect(JSON.parse(localStorage.getItem(playerKey)!).position).toBe(90);
  expect(audios[0].play).not.toHaveBeenCalled();
  expect(result.current.time.get().position).toBe(90);
  localStorage.setItem(playerKey, JSON.stringify({ queue: ["removed", "song"], index: 0, position: 90 }));
  const cold = renderHook(() => usePlayer(playerOptions()));
  expect(cold.result.current.queue).toEqual(["song"]);
  expect(cold.result.current.time.get().position).toBe(0);
  expect(audios[1].play).not.toHaveBeenCalled();
  expect(JSON.parse(localStorage.getItem(playerKey)!).position).toBe(0);
});

it("stores a duplicate-track queue switch at zero and keeps playing when storage becomes unavailable", () => {
  const { result } = renderHook(() => usePlayer(playerOptions()));
  act(() => result.current.play(["song", "song"]));
  const audio = audios[0];
  act(() => {
    audio.currentTime = 90;
    audio.dispatchEvent(new Event("timeupdate"));
    window.dispatchEvent(new Event("pagehide"));
  });
  expect(JSON.parse(localStorage.getItem(playerKey)!).position).toBe(90);
  act(() => result.current.jump(1));
  window.dispatchEvent(new Event("pagehide"));
  expect(JSON.parse(localStorage.getItem(playerKey)!)).toMatchObject({ index: 1, position: 0 });
  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Storage is disabled");
  });
  window.dispatchEvent(new Event("pagehide"));
  expect(storage).toHaveBeenCalledTimes(1);
  expect(audio.paused).toBe(false);
  expect(result.current.index).toBe(1);
});

it("restores the Music Center progress slider after refresh without pressing play", async () => {
  setSession(session({ id: "user:refresh", username: "refresh", role: "member" }, { csrfToken: "fixture" }));
  const song = track("direct", { durationMs: 200_000, title: "Refresh fixture song" });
  server.use(...musicHandlers({ tracks: [song] }));
  const key = "a-nas.music.user:refresh.player";
  const mounted = render(<MusicPanel userId="user:refresh" />);
  fireEvent.doubleClick(await screen.findByText(song.title));
  await waitFor(() => expect(audios[0].play).toHaveBeenCalledOnce());
  act(() => {
    audios[0].currentTime = 90;
    audios[0].dispatchEvent(new Event("timeupdate"));
  });
  expect(screen.getByRole("slider", { name: "播放进度" }).getAttribute("aria-valuenow")).toBe("90");
  window.dispatchEvent(new Event("pagehide"));
  const checkpoint = localStorage.getItem(key)!;
  mounted.unmount();
  localStorage.setItem(key, checkpoint);
  render(<MusicPanel userId="user:refresh" />);
  await waitFor(() =>
    expect(screen.getByRole("slider", { name: "播放进度" }).getAttribute("aria-valuenow")).toBe("90"),
  );
  expect(audios[1].play).not.toHaveBeenCalled();
});
it("does not transplant old progress to a repeated occurrence at the page exit boundary", () => {
  let checkpoint: unknown;
  const settings = playerOptions();
  const { result } = renderHook(() => {
    const player = usePlayer(settings);
    useLayoutEffect(() => {
      if (player.index !== 1) return;
      window.dispatchEvent(new Event("pagehide"));
      checkpoint = JSON.parse(localStorage.getItem(playerKey)!);
    }, [player.index]);
    return player;
  });
  act(() => result.current.play(["song", "song"]));
  act(() => {
    audios[0].currentTime = 90;
    audios[0].dispatchEvent(new Event("timeupdate"));
  });
  act(() => result.current.jump(1));
  expect(checkpoint).toMatchObject({ index: 1, position: 0 });
});
it("preserves position across two refreshes before direct metadata arrives", () => {
  const settings = playerOptions(false);
  localStorage.setItem(playerKey, JSON.stringify({ queue: ["song"], index: 0, position: 90 }));
  for (let reload = 0; reload < 2; reload++) {
    const view = renderHook(() => usePlayer(settings));
    window.dispatchEvent(new Event("pagehide"));
    const saved = localStorage.getItem(playerKey)!;
    expect(JSON.parse(saved)).toMatchObject({ queue: ["song"], index: 0, position: 90 });
    expect(audios[reload].play).not.toHaveBeenCalled();
    view.unmount();
    localStorage.setItem(playerKey, saved);
  }
  const final = renderHook(() => usePlayer(settings));
  act(() => audios[2].dispatchEvent(new Event("loadedmetadata")));
  expect(audios[2].currentTime).toBe(90);
  expect(final.result.current.playing).toBe(false);
});

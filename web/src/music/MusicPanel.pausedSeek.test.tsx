import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

const played: string[] = [];

beforeEach(() => {
  setSession(session({ id: "user:u1", username: "u1", role: "member" }, { csrfToken: "fixture-csrf" }));
  window.localStorage.clear();
  played.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  setSession();
});

sizedScrollers();

// rowOf is the table row that shows title; a test waits for it with waitFor.
function rowOf(title: string): HTMLElement {
  const row = screen.getAllByRole("row").find((candidate) => within(candidate).queryByText(title));
  if (!row) throw new Error(`no row shows ${title}`);
  return row;
}

// Supports time events on one inert media element without loading media bytes.
function controlledAudio() {
  const proto = HTMLMediaElement.prototype;
  const src = Object.getOwnPropertyDescriptor(proto, "src")!.set!;
  const paused = new WeakMap<HTMLMediaElement, boolean>();
  const assigned: string[] = [];

  vi.spyOn(proto, "src", "set").mockImplementation(function (this: HTMLMediaElement, url) {
    assigned.push(url);
    paused.set(this, true);
    this.currentTime = 0;
    src.call(this, url);
  });
  vi.spyOn(proto, "paused", "get").mockImplementation(function (this: HTMLMediaElement) {
    return paused.get(this) ?? true;
  });
  const play = vi.spyOn(proto, "play").mockImplementation(function (this: HTMLMediaElement) {
    played.push(this.src);
    paused.set(this, false);
    this.dispatchEvent(new Event("play"));
    this.dispatchEvent(new Event("playing"));
    return Promise.resolve();
  });
  vi.spyOn(proto, "pause").mockImplementation(function (this: HTMLMediaElement) {
    if (this.paused) return;
    paused.set(this, true);
    this.dispatchEvent(new Event("pause"));
  });
  vi.spyOn(proto, "load").mockImplementation(function (this: HTMLMediaElement) {
    paused.set(this, true);
    this.currentTime = 0;
  });
  return {
    assigned,
    playingElement() {
      const element = play.mock.contexts.at(-1);
      if (!(element instanceof HTMLMediaElement))
        throw new Error("expected the mounted player to play the synthetic media");
      return element;
    },
  };
}

describe("MusicPanel seeks after the pause timeout", () => {
  it.each(["resuming", "closing", "selecting another song"] as const)(
    "only remembers the latest seek after the paused decoder released its source, before %s",
    async (action) => {
      const decoded = track("file:paused-ape", {
        title: "合成解码曲",
        format: "ape",
        transcode: true,
        durationMs: 240_000,
      });
      const direct = track("file:direct", { title: "合成直读曲", format: "flac", durationMs: 240_000 });
      server.use(...musicHandlers({ tracks: [decoded, direct] }));
      const { assigned, playingElement } = controlledAudio();
      const view = render(<MusicPanel userId="user:u1" />);
      await screen.findByText(decoded.title);
      fireEvent.doubleClick(rowOf(decoded.title));
      const seek = screen.getByRole("slider", { name: "播放进度" });
      const audio = playingElement();
      fireEvent.timeUpdate(audio, { target: { currentTime: 4 } });
      expect(seek).toHaveAttribute("aria-valuenow", "4");

      const key = "a-nas.music.user:u1.player";
      const queue = JSON.parse(localStorage.getItem(key)!);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        fireEvent.click(screen.getByRole("button", { name: "暂停" }));
        act(() => vi.advanceTimersByTime(30_000));
        expect(audio.getAttribute("src")).toBeNull();
        expect(audio.paused).toBe(true);
        expect(assigned).toHaveLength(1);
        expect(played).toHaveLength(1);

        seek.focus();
        expect(seek).toHaveFocus();
        for (const position of ["9", "14"]) {
          fireEvent.keyDown(seek, { key: "ArrowRight" });
          expect(seek).toHaveAttribute("aria-valuenow", position);
          expect(audio.getAttribute("src")).toBeNull();
          expect(assigned).toHaveLength(1);
          expect(played).toHaveLength(1);
        }
        act(() => vi.advanceTimersByTime(30_000));
        expect(audio.getAttribute("src")).toBeNull();
        expect(seek).toHaveAttribute("aria-valuenow", "14");

        if (action === "resuming") {
          fireEvent.click(screen.getByRole("button", { name: "播放" }));
          expect(assigned).toHaveLength(2);
          expect(played).toHaveLength(2);
          expect(played.at(-1)).toMatch(/file%3Apaused-ape\/stream\?start=14\.000$/);
          expect(seek).toHaveAttribute("aria-valuenow", "14");
        } else if (action === "closing") {
          view.unmount();
          expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ ...queue, position: 14 });
          expect(assigned).toHaveLength(1);
          expect(played).toHaveLength(1);
        } else {
          fireEvent.doubleClick(rowOf(direct.title));
          expect(assigned).toHaveLength(2);
          expect(played.at(-1)).toMatch(/file%3Adirect\/stream$/);
          expect(seek).toHaveAttribute("aria-valuenow", "0");
          fireEvent.doubleClick(rowOf(decoded.title));
          expect(assigned).toHaveLength(3);
          expect(played.at(-1)).toMatch(/file%3Apaused-ape\/stream$/);
          expect(seek).toHaveAttribute("aria-valuenow", "0");
        }
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    },
  );

  it.each(["loaded decoder", "direct audio"] as const)("still seeks a paused %s as before", async (kind) => {
    const transcode = kind === "loaded decoder";
    const item = track("file:control", {
      title: "合成对照曲",
      format: transcode ? "ape" : "flac",
      transcode,
      durationMs: 240_000,
    });
    server.use(...musicHandlers({ tracks: [item] }));
    const { assigned, playingElement } = controlledAudio();
    const view = render(<MusicPanel userId="user:u1" />);
    await screen.findByText(item.title);
    fireEvent.doubleClick(rowOf(item.title));
    const audio = playingElement();
    const seek = screen.getByRole("slider", { name: "播放进度" });
    fireEvent.timeUpdate(audio, { target: { currentTime: 4 } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(screen.getByRole("button", { name: "暂停" }));
      act(() => vi.advanceTimersByTime(29_999));
      seek.focus();
      fireEvent.keyDown(seek, { key: "ArrowRight" });
      expect(seek).toHaveAttribute("aria-valuenow", "9");
      expect(played).toHaveLength(1);
      if (transcode) {
        expect(assigned).toHaveLength(2);
        expect(audio.getAttribute("src")).toMatch(/start=9\.000$/);
        act(() => vi.advanceTimersByTime(1));
        expect(audio.getAttribute("src")).toBeNull();
      } else {
        expect(assigned).toHaveLength(1);
        expect(audio.currentTime).toBe(9);
        act(() => vi.advanceTimersByTime(1));
        expect(audio.getAttribute("src")).toBe(assigned[0]);
      }
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it.each(["ended", "failed"] as const)("does not treat a %s decoder as a healthy timed pause", async (reason) => {
    const item = track("file:finished", { title: "合成终止曲", format: "ape", transcode: true, durationMs: 240_000 });
    server.use(
      ...musicHandlers({ tracks: [item] }),
      http.post("/api/v1/music/plays", ({ response }) => response(204).empty()),
    );
    const { assigned, playingElement } = controlledAudio();
    const view = render(<MusicPanel userId="user:u1" />);
    await screen.findByText(item.title);
    fireEvent.doubleClick(rowOf(item.title));
    const audio = playingElement();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      if (reason === "failed") {
        fireEvent.click(screen.getByRole("button", { name: "暂停" }));
        fireEvent.error(audio);
        act(() => vi.advanceTimersByTime(30_000));
      } else {
        fireEvent.ended(audio);
      }
      expect(audio.getAttribute("src")).toBeNull();
      const seek = screen.getByRole("slider", { name: "播放进度" });
      expect(seek).toHaveAttribute("aria-valuenow", "0");
      seek.focus();
      fireEvent.keyDown(seek, { key: "ArrowRight" });
      expect(seek).toHaveAttribute("aria-valuenow", "5");
      expect(assigned).toHaveLength(2);
      expect(audio.getAttribute("src")).toMatch(/start=5\.000$/);
      expect(played).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: "播放" }));
      expect(assigned).toHaveLength(2);
      expect(played).toHaveLength(2);
      expect(played.at(-1)).toMatch(/start=5\.000$/);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });
});

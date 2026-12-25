import { screen, within } from "@testing-library/react";
import { beforeEach, onTestFinished, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { sizedScrollers } from "../test/layout";
import * as api from "./api";
import { track } from "./testTracks";

export const library: api.Track[] = [
  track("file:a1", {
    title: "晴天",
    artist: "周杰伦",
    artists: ["周杰伦"],
    album: "叶惠美",
    albumId: "album:yhm",
    trackNo: 2,
    durationMs: 269_000,
  }),
  track("file:a2", {
    title: "以父之名",
    artist: "周杰伦",
    artists: ["周杰伦"],
    album: "叶惠美",
    albumId: "album:yhm",
    trackNo: 1,
    durationMs: 342_000,
  }),
  track("file:b1", {
    title: "Lantern Light",
    artist: "Mira Chen",
    artists: ["Mira Chen"],
    album: "Midnight",
    albumId: "album:mid",
    durationMs: 200_000,
  }),
];

export function setupMusicPanel() {
  const played: string[] = [];

  beforeEach(() => {
    // The global afterEach unmounts the player, which still calls pause() and load().
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    setSession(
      session(
        { id: "user:u1", username: "u1", role: "member" },
        { csrfToken: "csrf", expiresAt: "2026-10-11T00:00:00Z" },
      ),
    );
    window.localStorage.clear();
    played.length = 0;
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      played.push(this.src);
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  });

  // The song table is virtualized: its rows show only in a scroller of some size.
  sizedScrollers();

  return { played };
}

// rowOf is the table row that shows title; a test waits for it with waitFor.
export function rowOf(title: string): HTMLElement {
  const row = screen.getAllByRole("row").find((candidate) => within(candidate).queryByText(title));
  if (!row) throw new Error(`no row shows ${title}`);
  return row;
}

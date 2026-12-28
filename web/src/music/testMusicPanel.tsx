import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { http, type RequestHandler } from "msw";
import { beforeEach, expect, onTestFinished, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { type MusicOptions, musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { apiError, server } from "../test/server";
import * as api from "./api";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

export const library: api.Track[] = [
  track("file:a1", {
    title: "晴天",
    artist: "周杰伦",
    artists: ["周杰伦"],
    album: "叶惠美",
    albumId: "album:yhm",
    trackNo: 2,
    genres: ["国语流行"],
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

export const stamp = "2026-10-10T00:00:00Z";
export const playlist = (id: string, name: string, trackIds: string[]): api.Playlist => ({
  id,
  name,
  trackIds,
  createdAt: stamp,
  updatedAt: stamp,
});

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

// openMusic shows the music window beside another app and waits for its songs.
// The handlers answer before the window's usual ones.
export async function openMusic(options: Partial<MusicOptions> = {}, ...handlers: RequestHandler[]) {
  const tracks = options.tracks ?? library;
  server.use(...musicHandlers({ ...options, tracks }));
  server.use(...handlers);
  const view = render(
    <>
      <MusicPanel userId="user:u1" />
      <button type="button">另一个应用</button>
    </>,
  );
  await screen.findAllByText(tracks[0].title);
  return view;
}

export const failure = (status: number, code = "service_unavailable") => Response.json(apiError(code), { status });

// failsOnce refuses the next read of a part of the music service, such as "tracks".
export const failsOnce = (part: string) => http.get(`*/api/v1/music/${part}`, () => failure(503), { once: true });

// rowOf is the table row that shows title; a test waits for it with waitFor.
export function rowOf(title: string): HTMLElement {
  const row = screen.getAllByRole("row").find((candidate) => within(candidate).queryByText(title));
  if (!row) throw new Error(`no row shows ${title}`);
  return row;
}

// titles are those of the library's songs in the table, from the top.
export const titles = () =>
  screen.getAllByRole("row").flatMap((row) => {
    const song = library.find((item) => within(row).queryByText(item.title));
    return song ? [song.title] : [];
  });

// goTo opens a place of the sidebar.
export const goTo = async (name: string) =>
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }));

// press clicks the named buttons of an area in turn, each once it can be used.
export async function press(area: Pick<typeof screen, "getByRole">, ...names: string[]) {
  for (const name of names) {
    const button = await waitFor(() => {
      const found = area.getByRole("button", { name });
      expect(found).toBeEnabled();
      return found;
    });
    fireEvent.click(button);
  }
}

export const playerBar = () => within(screen.getByRole("contentinfo", { name: "播放控制" }));

// chooseFromMenu opens the menu of a song's row and takes an entry of it.
export function chooseFromMenu(title: string, ...entries: Array<string | RegExp>) {
  fireEvent.contextMenu(rowOf(title));
  for (const name of entries) fireEvent.click(screen.getByRole("menuitem", { name }));
}

// grab starts to drag what is at from and returns what the browser carries along.
export function grab(from: HTMLElement) {
  const items = new Map<string, string>();
  const dataTransfer = {
    get types() {
      return [...items.keys()];
    },
    setData: (type: string, value: string) => items.set(type, value),
    getData: (type: string) => items.get(type) ?? "",
    setDragImage: vi.fn(),
  };
  fireEvent.dragStart(from, { dataTransfer });
  return dataTransfer;
}

// drag moves what is grabbed at from to another place of the window.
export function drag(from: HTMLElement, to: () => HTMLElement) {
  const dataTransfer = grab(from);
  fireEvent.dragOver(to(), { dataTransfer });
  fireEvent.drop(to(), { dataTransfer });
}

// audio is the element of the song last started.
export const audio = () => vi.mocked(HTMLMediaElement.prototype.play).mock.contexts.at(-1) as HTMLMediaElement;

// playTo is the clock of the playing song reaching seconds.
export const playTo = (seconds: number) => fireEvent.timeUpdate(audio(), { target: { currentTime: seconds } });

// hear plays the ten seconds after which a song counts as played.
export function hear(title: string) {
  fireEvent.doubleClick(rowOf(title));
  act(() => {
    for (let second = 1; second <= 10; second++) playTo(second);
  });
}

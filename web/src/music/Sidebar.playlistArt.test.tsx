import { fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { coverURL, type Playlist } from "./api";
import { MusicContext } from "./context";
import { buildIndex, type LibraryIndex } from "./library";
import { PlayerBar } from "./PlayerBar";
import { usePlayer } from "./player";
import { Sidebar } from "./Sidebar";
import { track } from "./testTracks";

const storageKey = "playlist-art-test";
const noop = () => undefined;
const date = "2026-10-10T00:00:00Z";

const playlist = (name: string, trackIds: string[]): Playlist => ({
  id: `playlist:${name}`,
  name,
  trackIds,
  createdAt: date,
  updatedAt: date,
});

function Window({ index, playlists }: { index: LibraryIndex; playlists: Playlist[] }) {
  const player = usePlayer({ storageKey, tracks: index.byId, ready: true, onPlayed: noop, onError: noop });
  const searchRef = useRef<HTMLInputElement>(null);
  return (
    <MusicContext.Provider
      value={{
        index,
        player,
        playlists,
        favorites: new Set(),
        favoritesReady: true,
        open: noop,
        markFavorites: noop,
        toggleFavorite: noop,
        showMenu: noop,
        addToPlaylist: noop,
      }}
    >
      <Sidebar
        place={{ kind: "songs" }}
        query=""
        searchRef={searchRef}
        libraryReady
        scanStartFailed={false}
        onRetryCatalog={noop}
        counts={{ tracks: index.tracks.length, albums: 0, artists: 0, genres: 0, favorites: 0 }}
        onPlace={noop}
        onQuery={noop}
        canCreatePlaylist
        onCheckCreate={noop}
        onCreatePlaylist={noop}
        onRescan={noop}
        onSources={noop}
      />
      <PlayerBar view={undefined} onView={noop} />
    </MusicContext.Provider>
  );
}

function images(name: string) {
  return Array.from(screen.getByText(name).closest("button")!.querySelectorAll("img"), (img) =>
    img.getAttribute("src"),
  );
}

function smallCovers(...ids: string[]) {
  return ids.map((id) => coverURL(id));
}

beforeEach(() => {
  window.localStorage.removeItem(storageKey);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(noop);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(noop);
});

afterEach(() => vi.restoreAllMocks());

describe("sidebar playlist artwork", () => {
  it("does not look up large playlists again when muting the player", () => {
    const items = ["file:missing", "file:shared", "file:no-art"];
    const index = buildIndex([track(items[1], { coverId: "shared-art" }), track(items[2])]);
    const reads = vi.spyOn(index.byId, "get");
    const playlists = Array.from({ length: 12 }, (_, i) =>
      playlist(
        `合成歌单 ${i}`,
        Array.from({ length: 2_000 }, (_, j) => items[j % items.length]),
      ),
    );
    render(<Window index={index} playlists={playlists} />);
    expect(reads).toHaveBeenCalledTimes(24_000);
    expect(images("合成歌单 0")).toEqual([coverURL("shared-art", "large")]);

    reads.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "静音" }));
    expect(screen.getByRole("button", { name: "取消静音" })).toBeTruthy();
    expect(reads).toHaveBeenCalledTimes(0);
    expect(images("合成歌单 0")).toEqual([coverURL("shared-art", "large")]);
  });

  it("tracks artwork changes, missing songs, duplicate slots and the first four distinct covers in playlist order", () => {
    const first = track("file:a", { coverId: "one" });
    const shared = track("file:b", { coverId: "one" });
    const other = [
      track("file:c", { coverId: "two" }),
      track("file:d", { coverId: "three" }),
      track("file:e", { coverId: "four" }),
      track("file:f", { coverId: "five" }),
      track("file:no-art"),
    ];
    const missing = "file:missing";
    const list = playlist("收藏留影", [missing, first.id, first.id, shared.id, ...other.map(({ id }) => id)]);
    const { rerender } = render(<Window index={buildIndex([first, shared, ...other])} playlists={[list]} />);
    expect(images(list.name)).toEqual(smallCovers("one", "two", "three", "four"));

    // The library refresh can replace the cover on the same file and add
    // back a formerly missing file without editing the playlist.
    const refreshed = buildIndex([
      track(missing, { coverId: "back" }),
      { ...first, coverId: "new" },
      shared,
      ...other.slice(1),
    ]);
    rerender(<Window index={refreshed} playlists={[list]} />);
    expect(images(list.name)).toEqual(smallCovers("back", "new", "one", "three"));

    const changed = { ...list, trackIds: ["file:f", "file:e", shared.id, missing, ...list.trackIds] };
    rerender(<Window index={refreshed} playlists={[changed]} />);
    expect(images(list.name)).toEqual(smallCovers("five", "four", "one", "back"));

    rerender(
      <Window
        index={refreshed}
        playlists={[{ ...list, trackIds: ["file:no-art", missing, missing, "file:absent"] }]}
      />,
    );
    expect(images(list.name)).toEqual([coverURL("back", "large")]);
  });

  it("recomputes only the playlist whose tracks changed", () => {
    const index = buildIndex([track("file:a", { coverId: "a" }), track("file:b", { coverId: "b" })]);
    const first = playlist("歌单甲", ["file:a"]);
    const second = playlist("歌单乙", ["file:b"]);
    const { rerender } = render(<Window index={index} playlists={[first, second]} />);
    const reads = vi.spyOn(index.byId, "get");
    rerender(<Window index={index} playlists={[{ ...first, trackIds: ["file:b"] }, second]} />);
    expect(reads.mock.calls).toEqual([["file:b"]]);
    expect(images(first.name)).toEqual([coverURL("b", "large")]);
    expect(images(second.name)).toEqual([coverURL("b", "large")]);
  });
});

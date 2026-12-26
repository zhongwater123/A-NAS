import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { buildIndex } from "./library";
import { track } from "./testTracks";
import { AlbumsView } from "./views";

const music = vi.hoisted(() => ({
  index: undefined as unknown,
  open: vi.fn(),
  showMenu: vi.fn(),
  player: { play: vi.fn() },
}));
vi.mock("./context", async (original) => ({
  ...(await original<typeof import("./context")>()),
  useMusic: () => music,
}));

type Sort = Parameters<typeof AlbumsView>[0]["sort"];
function mount(albums: Array<{ title: string; artist: string; year?: number; addedAt?: string }>) {
  music.index = buildIndex(
    albums.map(({ title, artist, year, addedAt }, i) =>
      track(`track-${i}`, {
        albumId: `album-${i}`,
        album: title,
        artist,
        year,
        ...(addedAt ? { addedAt } : {}),
      }),
    ),
  );
  function Fixture() {
    const [sort, setSort] = useState<Sort>("title");
    return <AlbumsView sort={sort} onSort={setSort} />;
  }
  render(<Fixture />);
  return {
    select: screen.getByRole("combobox", { name: "排序方式" }),
    titles: () =>
      screen
        .getAllByRole("button", { name: /^打开专辑 / })
        .map((b) => b.getAttribute("aria-label")?.slice("打开专辑 ".length)),
  };
}

afterEach(() => {
  vi.clearAllMocks();
});
it("sorts album cards by natural numeric artist names", async () => {
  const { select, titles } = mount([
    { title: "First Collection", artist: "Artist10" },
    { title: "Second Collection", artist: "Artist2" },
  ]);
  expect(titles()).toEqual(["First Collection", "Second Collection"]);
  await userEvent.selectOptions(select, "artist");
  expect(titles()).toEqual(["Second Collection", "First Collection"]);
  expect(music.player.play).not.toHaveBeenCalled();
});
it("uses natural numeric album titles as the tie break for the same artist", async () => {
  const { select, titles } = mount([
    { title: "Volume10", artist: "Artist" },
    { title: "Volume2", artist: "Artist" },
    { title: "Volume1", artist: "Artist" },
  ]);
  expect(titles()).toEqual(["Volume1", "Volume2", "Volume10"]);
  await userEvent.selectOptions(select, "artist");
  expect(titles()).toEqual(["Volume1", "Volume2", "Volume10"]);
});
it("uses natural numeric album titles within equal artists and ignores artist capitalization", async () => {
  const { select, titles } = mount([
    { title: "Album10", artist: "Artist2" },
    { title: "Album2", artist: "artist2" },
    { title: "Album1", artist: "Artist2" },
  ]);
  expect(titles()).toEqual(["Album1", "Album2", "Album10"]);
  await userEvent.selectOptions(select, "artist");
  expect(titles()).toEqual(["Album1", "Album2", "Album10"]);
  expect(music.player.play).not.toHaveBeenCalled();
});
it("keeps title, year, and recent-addition ordering with stable equal keys", async () => {
  const { select, titles } = mount([
    { title: "Collection10", artist: "Artist", year: 2018, addedAt: "2026-10-02T00:00:00Z" },
    { title: "Collection2", artist: "Artist", year: 2021, addedAt: "2026-10-01T00:00:00Z" },
    { title: "Collection1", artist: "Artist", year: 2021, addedAt: "2026-10-02T00:00:00Z" },
  ]);
  expect(titles()).toEqual(["Collection1", "Collection2", "Collection10"]);
  const user = userEvent.setup();
  await user.selectOptions(select, "year");
  expect(titles()).toEqual(["Collection1", "Collection2", "Collection10"]);
  await user.selectOptions(select, "added");
  expect(titles()).toEqual(["Collection1", "Collection10", "Collection2"]);
  await user.selectOptions(select, "title");
  expect(titles()).toEqual(["Collection1", "Collection2", "Collection10"]);
});

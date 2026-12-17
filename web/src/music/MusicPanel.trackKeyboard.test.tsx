import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers({ height: 192 });
afterEach(() => {
  vi.restoreAllMocks();
  setSession();
});
it("keyboard activates the second track and restores focus after actions menu", async () => {
  setSession(session({ id: "user:u1" }, { csrfToken: "synthetic" }));
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  server.use(
    ...musicHandlers({ tracks: [track("file:a", { title: "Fixture 1" }), track("file:b", { title: "Fixture 2" })] }),
  );
  render(<MusicPanel userId="user:u1" />);
  const row = (await screen.findByText("Fixture 2")).closest("[role=row]")!;
  const grid = screen.getByRole("grid", { name: "歌曲" });
  grid.focus();
  fireEvent.keyDown(grid, { key: "ArrowDown" });
  fireEvent.keyDown(grid, { key: "ArrowDown" });
  fireEvent.keyDown(grid, { key: "F10", shiftKey: true });
  expect(row).toHaveAttribute("aria-selected", "true");
  expect(grid).toHaveAttribute("aria-activedescendant", row.id);
  const play = screen.getByRole("menuitem", { name: "播放" });
  await waitFor(() => expect(play).toHaveFocus());
  fireEvent.keyDown(play, { key: "ArrowDown" });
  const next = screen.getByRole("menuitem", { name: "下一首播放" });
  await waitFor(() => expect(next).toHaveFocus());
  fireEvent.keyDown(next, { key: "ArrowDown" });
  const enqueue = screen.getByRole("menuitem", { name: "添加到播放队列" });
  await waitFor(() => expect(enqueue).toHaveFocus());
  fireEvent.keyDown(enqueue, { key: "ArrowDown" });
  const playlists = screen.getByRole("menuitem", { name: "添加到歌单" });
  await waitFor(() => expect(playlists).toHaveFocus());
  fireEvent.keyDown(playlists, { key: "ArrowRight" });
  const create = screen.getByRole("menuitem", { name: "新建歌单…" });
  await waitFor(() => expect(create).toHaveFocus());
  fireEvent.keyDown(create, { key: "ArrowLeft" });
  await waitFor(() => expect(playlists).toHaveFocus());
  expect(playlists).toHaveAttribute("aria-expanded", "false");
  fireEvent.keyDown(playlists, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(grid).toHaveFocus();
  fireEvent.keyDown(grid, { key: "ContextMenu" });
  await waitFor(() => expect(screen.getByRole("menuitem", { name: "播放" })).toHaveFocus());
  await userEvent.setup().tab();
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(grid).not.toHaveFocus();
  fireEvent.contextMenu(row);
  expect(await screen.findByRole("menuitem", { name: "下一首播放" })).toBeVisible();
  expect(within(grid).getByText("Fixture 2")).toBeVisible();
});

it("keeps row-button select-all and gives pointer context to the selected positional row", async () => {
  setSession(session({ id: "user:u1" }, { csrfToken: "synthetic" }));
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  const source = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
  server.use(
    ...musicHandlers({ tracks: [track("file:a", { title: "Fixture 1" }), track("file:b", { title: "Fixture 2" })] }),
  );
  render(
    <>
      <button type="button">Fixture outside</button>
      <MusicPanel userId="user:u1" />
    </>,
  );
  const first = (await screen.findByText("Fixture 1")).closest<HTMLElement>("[role=row]")!;
  const second = screen.getByText("Fixture 2").closest<HTMLElement>("[role=row]")!;
  const grid = screen.getByRole("grid", { name: "歌曲" });
  const outside = screen.getByRole("button", { name: "Fixture outside" });
  outside.focus();
  expect(fireEvent.keyDown(outside, { key: "a", ctrlKey: true })).toBe(true);
  expect(first).toHaveAttribute("aria-selected", "false");
  const favorite = within(first).getByRole("button", { name: "收藏" });
  favorite.focus();
  expect(fireEvent.keyDown(favorite, { key: "a", metaKey: true })).toBe(false);
  expect(first).toHaveAttribute("aria-selected", "true");
  expect(second).toHaveAttribute("aria-selected", "true");

  fireEvent.click(first);
  grid.focus();
  fireEvent.keyDown(grid, { key: "Home" });
  expect(grid).toHaveAttribute("aria-activedescendant", first.id);
  fireEvent.contextMenu(second);
  expect(second).toHaveAttribute("aria-selected", "true");
  expect(grid).toHaveAttribute("aria-activedescendant", second.id);
  await userEvent.setup().keyboard("{Escape}");
  await waitFor(() => expect(grid).toHaveFocus());
  fireEvent.keyDown(grid, { key: "Enter" });
  await waitFor(() => expect(source.mock.calls.some(([url]) => url.includes("file%3Ab"))).toBe(true));
});

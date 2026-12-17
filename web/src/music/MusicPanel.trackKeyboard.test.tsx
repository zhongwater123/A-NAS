import { fireEvent, render, screen, within } from "@testing-library/react";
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
  expect(play).toHaveFocus();
  fireEvent.keyDown(play, { key: "ArrowDown" });
  const next = screen.getByRole("menuitem", { name: "下一首播放" });
  expect(next).toHaveFocus();
  fireEvent.keyDown(next, { key: "ArrowDown" });
  const enqueue = screen.getByRole("menuitem", { name: "添加到播放队列" });
  expect(enqueue).toHaveFocus();
  fireEvent.keyDown(enqueue, { key: "ArrowDown" });
  const playlists = screen.getByRole("menuitem", { name: "添加到歌单" });
  expect(playlists).toHaveFocus();
  fireEvent.keyDown(playlists, { key: "ArrowRight" });
  const create = screen.getByRole("menuitem", { name: "新建歌单…" });
  expect(create).toHaveFocus();
  fireEvent.keyDown(create, { key: "ArrowLeft" });
  expect(playlists).toHaveFocus();
  expect(screen.queryByRole("menuitem", { name: "新建歌单…" })).toBeNull();
  fireEvent.keyDown(playlists, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(grid).toHaveFocus();
  fireEvent.keyDown(grid, { key: "ContextMenu" });
  expect(screen.getByRole("menuitem", { name: "播放" })).toHaveFocus();
  await userEvent.setup().tab();
  expect(screen.queryByRole("menu")).toBeNull();
  expect(grid).not.toHaveFocus();
  fireEvent.contextMenu(row);
  expect(await screen.findByRole("menuitem", { name: "下一首播放" })).toBeVisible();
  expect(within(grid).getByText("Fixture 2")).toBeVisible();
});

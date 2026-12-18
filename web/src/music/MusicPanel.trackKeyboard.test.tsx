import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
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

it.each([true, false])("limits the final playlist fallback to a keyboard origin (%s)", async (keyboard) => {
  setSession(session({ id: "user:u1" }, { csrfToken: "synthetic" }));
  const date = "2026-10-10T00:00:00Z";
  const list = { id: "playlist:fixture", name: "夜跑", trackIds: ["file:a"], createdAt: date, updatedAt: date };
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const writes: string[][] = [];
  server.use(
    ...musicHandlers({ tracks: [track("file:a", { title: "Fixture 1" })], playlists: [list] }),
    http.patch("/api/v1/music/playlists/{playlistId}", async ({ request, response }) => {
      const { trackIds = [] } = await request.json();
      writes.push(trackIds);
      await ready;
      return response(200).json({ ...list, trackIds });
    }),
  );
  render(<MusicPanel userId="user:u1" />);
  fireEvent.click(await screen.findByRole("button", { name: /夜跑/ }));
  const grid = await screen.findByRole("grid", { name: "歌曲" });
  if (keyboard) {
    grid.focus();
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "F10", shiftKey: true });
  } else {
    fireEvent.contextMenu(within(grid).getByText("Fixture 1"));
  }
  const remove = screen.getByRole("menuitem", { name: "从歌单移除" });
  if (keyboard) {
    remove.focus();
    fireEvent.keyDown(remove, { key: "Enter" });
  } else {
    fireEvent.click(remove);
  }
  const rename = screen.getByRole("button", { name: "重命名歌单" });
  try {
    await waitFor(() => expect(writes).toEqual([[]]));
    const empty = await screen.findByText("歌单还是空的");
    const region = empty.closest('[role="region"]');
    expect(region).not.toBeNull();
    if (keyboard) expect(region).toHaveFocus();
    else expect(region).not.toHaveFocus();
  } finally {
    rename.focus();
    release();
  }
  expect(rename).toHaveFocus();
});

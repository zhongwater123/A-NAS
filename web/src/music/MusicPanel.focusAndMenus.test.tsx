import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicFavorites, musicHandlers, musicStatus } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { apiError, http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

const addedAt = "2026-10-10T00:00:00Z";
const songs = [
  track("file:a", { title: "第一首", lyrics: true, durationMs: 200_000 }),
  track("file:b", { title: "第二首" }),
];

sizedScrollers();
beforeEach(() => {
  setSession(session({ id: "user:u1" }, { csrfToken: "synthetic" }));
  localStorage.clear();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
});
afterEach(() => {
  onlineManager.setOnline(true);
  vi.restoreAllMocks();
  setSession();
});

const rowOf = async (title: string) =>
  (await within(await screen.findByRole("grid", { name: "歌曲" })).findByText(title)).closest<HTMLElement>(
    "[role=row]",
  )!;
const lyrics = http.get("/api/v1/music/tracks/{trackId}/lyrics", ({ response }) =>
  response(200).json({ text: "[00:01.00]第一句" }),
);

it("scans and reads favorites and lyrics while the browser reports offline", async () => {
  server.use(...musicHandlers({ tracks: songs, favorites: [{ trackId: "file:a", addedAt }] }), lyrics);
  let scans = 0;
  server.use(
    http.post("/api/v1/music/library/scan", ({ response }) => {
      scans++;
      return response(202).json(musicStatus(songs.length));
    }),
  );
  act(() => onlineManager.setOnline(false));
  render(<MusicPanel userId="user:u1" />);
  const row = await rowOf("第一首");
  expect(await within(row).findByRole("button", { name: "取消收藏" })).toBeEnabled();
  fireEvent.doubleClick(row);
  fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
  expect(await screen.findByText("第一句")).toBeInTheDocument();
  await waitFor(() => expect(scans).toBe(1));
});

it("closes the lyrics with Escape after a click on their title", async () => {
  server.use(...musicHandlers({ tracks: songs }), lyrics);
  const user = userEvent.setup();
  render(<MusicPanel userId="user:u1" />);
  fireEvent.doubleClick(await rowOf("第一首"));
  fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
  const stage = await screen.findByRole("region", { name: "正在播放" });
  await user.click(within(stage).getAllByText("第一首")[0]);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("region", { name: "正在播放" })).toBeNull();
});

it("puts the focus in the name of a playlist made from a song's menu, and says why a second must wait", async () => {
  server.use(
    ...musicHandlers({ tracks: songs }),
    http.post("/api/v1/music/playlists", ({ response }) =>
      response.untyped(Response.json(apiError("service_unavailable"), { status: 503 })),
    ),
  );
  const user = userEvent.setup();
  render(<MusicPanel userId="user:u1" />);
  const row = await rowOf("第一首");
  const newPlaylist = async () => {
    screen.getByRole("grid", { name: "歌曲" }).focus();
    fireEvent.contextMenu(row);
    await user.click(screen.getByRole("menuitem", { name: "添加到歌单" }));
    await user.click(await screen.findByRole("menuitem", { name: "新建歌单…" }));
  };
  await newPlaylist();
  expect(screen.getByRole("textbox", { name: "歌单名称" })).toHaveFocus();
  await user.keyboard("夜跑{Enter}");
  await screen.findByRole("button", { name: "核对歌单" });
  await newPlaylist();
  expect(await screen.findByText("请先核对歌单")).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "歌单名称" })).toBeNull();
});

it("plays the chosen song although the list changed under its menu", async () => {
  server.use(
    ...musicHandlers({
      tracks: songs,
      favorites: [
        { trackId: "file:a", addedAt },
        { trackId: "file:b", addedAt },
      ],
    }),
    ...musicFavorites().handlers,
  );
  const user = userEvent.setup();
  const source = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
  render(<MusicPanel userId="user:u1" />);
  await rowOf("第一首");
  await user.click(await screen.findByRole("button", { name: /我的收藏/ }));
  fireEvent.contextMenu(await rowOf("第一首"));
  const play = screen.getByRole("menuitem", { name: "播放" });
  expect(fireEvent.contextMenu(play)).toBe(false);
  fireEvent.click(within(await rowOf("第二首")).getByRole("button", { name: "取消收藏", hidden: true }));
  await waitFor(() => expect(screen.queryByText("第二首")).toBeNull());
  fireEvent.click(play);
  await waitFor(() => expect(source.mock.calls.some(([url]) => url.includes("file%3Aa"))).toBe(true));
});

it("leaves Space to the player until a song is reached with the keyboard", async () => {
  server.use(...musicHandlers({ tracks: songs }));
  render(<MusicPanel userId="user:u1" />);
  const first = await rowOf("第一首");
  const second = await rowOf("第二首");
  const grid = screen.getByRole("grid", { name: "歌曲" });
  fireEvent.click(first);
  fireEvent.click(second, { ctrlKey: true });
  fireEvent.keyDown(grid, { key: " " });
  expect(first).toHaveAttribute("aria-selected", "true");
  expect(second).toHaveAttribute("aria-selected", "true");
  fireEvent.keyDown(grid, { key: "Home" });
  fireEvent.keyDown(grid, { key: " " });
  expect(first).toHaveAttribute("aria-selected", "false");
  expect(second).toHaveAttribute("aria-selected", "true");
});

import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect, it, onTestFinished, vi } from "vitest";

import { onSessionEnded, setSession, setWriteGate } from "../api/client";
import { deferred } from "../test/deferred";
import { musicFavorites, musicHandlers, musicStatus } from "../test/handlers/music";
import { http, server } from "../test/server";
import * as api from "./api";
import { MusicPanel } from "./MusicPanel";
import styles from "./music.module.css";
import {
  audio,
  chooseFromMenu,
  goTo,
  library,
  openMusic,
  playerBar,
  playlist,
  press,
  rowOf,
  setupMusicPanel,
  stamp,
} from "./testMusicPanel";
import { track } from "./testTracks";

const { played } = setupMusicPanel();

it("loads the library, starts a scan and plays a song on double click, also while the browser reports offline", async () => {
  onTestFinished(() => onlineManager.setOnline(true));
  onlineManager.setOnline(false);
  let scans = 0;
  await openMusic(
    {},
    http.post("/api/v1/music/library/scan", ({ response }) => {
      scans++;
      return response(202).json(musicStatus(library.length));
    }),
  );
  await waitFor(() => expect(scans).toBe(1));
  expect(screen.getByText("全部歌曲 · 3 首 · 14 分钟")).toBeVisible();

  fireEvent.doubleClick(rowOf("晴天"));
  expect(played).toEqual([expect.stringContaining("/api/v1/music/tracks/file%3Aa1/stream")]);
  expect(playerBar().getByText("晴天")).toBeVisible();

  const queue = playerBar().getByRole("button", { name: "播放队列" });
  expect(queue).toHaveTextContent("3");
  fireEvent.click(queue);
  const panel = screen.getByRole("complementary", { name: "播放队列" });
  fireEvent.click(within(panel).getByRole("button", { name: "播放 Lantern Light" }));
  expect(played.at(-1)).toContain("file%3Ab1/stream");
  fireEvent.click(queue);
  expect(panel).not.toBeInTheDocument();
});

it("keeps the media mocks until test cleanup releases the player", async () => {
  await openMusic();
  // An early restore leaves jsdom to report unimplemented methods without failing the test.
  const pause = vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
  const load = vi.mocked(HTMLMediaElement.prototype.load).mockClear();
  onTestFinished(() => {
    expect(pause).toHaveBeenCalled();
    expect(load).toHaveBeenCalled();
  });
});

it.each([
  { status: musicStatus(0, { scan: { state: "scanning", done: 0, total: 0 } }), says: "正在整理你的音乐" },
  {
    status: musicStatus(0, { scan: { state: "idle", done: 0, total: 0, error: "volume_unavailable" } }),
    says: "数据卷暂时不可用",
  },
  { status: musicStatus(3, { version: 2 }), says: "歌曲列表尚未更新" },
  { status: undefined, says: "正在等待扫描状态" },
])("does not call the library empty while “$says” is what the scan tells", async ({ status, says }) => {
  server.use(...musicHandlers({ tracks: [] }));
  server.use(
    http.post("/api/v1/music/library/scan", ({ response }) =>
      status ? response(202).json(status) : HttpResponse.error(),
    ),
    ...(status ? [] : [http.get("/api/v1/music/library", () => HttpResponse.error())]),
  );
  render(<MusicPanel userId="user:u1" />);
  expect(await screen.findByRole("heading", { name: says })).toBeVisible();
  expect(screen.queryByRole("heading", { name: "还没有音乐" })).toBeNull();
});

it("explains how to add music when the library is empty", async () => {
  server.use(...musicHandlers({ tracks: [] }));
  const openFiles = vi.fn();
  render(<MusicPanel userId="user:u1" onOpenFiles={openFiles} />);
  expect(await screen.findByRole("heading", { name: "还没有音乐" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "打开文件管理" }));
  expect(openFiles).toHaveBeenCalledOnce();
});

it.each([
  { place: "我的收藏", saved: false, says: "还没有收藏" },
  { place: "我的收藏", saved: true, says: "收藏的歌曲暂不可用" },
  { place: "最近播放", saved: false, says: "还没有播放记录" },
  { place: "最近播放", saved: true, says: "最近播放的歌曲暂不可用" },
  { place: "验收歌单", saved: false, says: "歌单还是空的" },
  { place: "验收歌单", saved: true, says: "歌单中的歌曲暂不可用" },
])("says “$says” in $place with songs the library lost: $saved", async ({ place, saved, says }) => {
  const lost = saved ? ["file:lost"] : [];
  await openMusic({
    favorites: lost.map((trackId) => ({ trackId, addedAt: stamp })),
    recent: lost.map((trackId) => ({ trackId, playedAt: stamp, plays: 1 })),
    playlists: [playlist("playlist:1", "验收歌单", lost)],
  });
  await goTo(place);
  expect(await screen.findByText(says)).toBeVisible();
  expect(screen.queryAllByText(/ · 1 首暂不可用/)).toHaveLength(lost.length);
  expect(screen.getByRole("button", { name: "播放全部" })).toBeDisabled();
});

it.each([
  { transcode: false, says: "无法播放“晴天”" },
  { transcode: true, says: "无法播放“晴天”的转码音频" },
])("names a song that cannot play and tries it again on request: $says", async ({ transcode, says }) => {
  await openMusic({ tracks: [{ ...library[0], transcode }] });
  fireEvent.doubleClick(rowOf("晴天"));
  fireEvent.error(audio());
  expect(await screen.findByText(says)).toBeVisible();
  expect(playerBar().getByText("晴天")).toBeVisible();
  await press(playerBar(), "播放");
  expect(played).toHaveLength(2);
});

it("says that the browser blocked a play and plays on the next press", async () => {
  await openMusic();
  const play = vi.mocked(HTMLMediaElement.prototype.play);
  play.mockRejectedValueOnce(new DOMException("play refused", "NotAllowedError"));
  fireEvent.doubleClick(rowOf("晴天"));
  expect(await screen.findByText("浏览器阻止了播放，请再次点按播放")).toBeVisible();
  fireEvent.click(playerBar().getByRole("button", { name: "播放" }));
  expect(play).toHaveBeenCalledTimes(2);
  expect(played).toEqual([expect.stringContaining("file%3Aa1/stream")]);
});

it("plays an album and then the next song taken from another card's menu", async () => {
  await openMusic();
  await goTo("专辑");
  const first = screen.getByRole("button", { name: "播放专辑 叶惠美" });
  const second = screen.getByRole("button", { name: "播放专辑 Midnight" });
  fireEvent.click(first);
  expect(played.at(-1)).toContain("file%3Aa2/stream");
  expect(first.closest("article")).toHaveClass(styles.playing);
  fireEvent.contextMenu(second);
  fireEvent.click(screen.getByRole("menuitem", { name: "下一首播放" }));
  fireEvent.click(playerBar().getByRole("button", { name: "下一首" }));
  expect(played.at(-1)).toContain("file%3Ab1/stream");
  expect(first.closest("article")).not.toHaveClass(styles.playing);
  expect(second.closest("article")).toHaveClass(styles.playing);
});

it("sorts an artist's numbered albums by value", async () => {
  await openMusic({
    tracks: [10, 2].map((number) =>
      track(`file:v${number}`, { artist: "周杰伦", album: `Volume ${number}`, albumId: `album:v${number}` }),
    ),
  });
  await goTo("专辑");
  fireEvent.change(screen.getByRole("combobox", { name: "排序方式" }), { target: { value: "artist" } });
  expect(screen.getAllByRole("button", { name: /^Volume/ }).map((title) => title.textContent)).toEqual([
    "Volume 2",
    "Volume 10",
  ]);
});

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const playFromMenu = (name: RegExp) => {
  fireEvent.contextMenu(button(name));
  fireEvent.click(screen.getByRole("menuitem", { name: "播放" }));
};
it.each([
  { place: "专辑", open: "打开专辑 叶惠美", play: () => fireEvent.click(button("播放专辑 叶惠美")) },
  { place: "歌手", open: "打开歌手 周杰伦", play: () => fireEvent.click(button("播放 周杰伦 的歌曲")) },
  { place: "类型", open: /^国语流行/, play: () => playFromMenu(/^国语流行/) },
])("plays and lists what a rescan found under the same $place", async ({ place, open, play }) => {
  await openMusic();
  await screen.findByText("音乐库已是最新");
  await goTo(place);
  server.use(
    http.post("/api/v1/music/library/scan", ({ response }) => response(202).json(musicStatus(1, { version: 2 }))),
    http.get("/api/v1/music/tracks", ({ response }) =>
      response(200).json({ version: 2, items: [{ ...library[0], id: "file:new", title: "新歌曲" }] }),
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "重新扫描音乐库" }));
  await screen.findByText("1 首歌曲");
  play();
  expect(played.at(-1)).toContain("file%3Anew/stream");
  fireEvent.click(button(open));
  expect(await waitFor(() => rowOf("新歌曲"))).toBeVisible();
  const navigation = within(screen.getByRole("navigation", { name: "音乐导航" }));
  expect(navigation.getByRole("button", { current: "page" })).toHaveTextContent(place);
});

it("works the song list with the keyboard", async () => {
  const user = userEvent.setup();
  await openMusic();
  const grid = screen.getByRole("grid", { name: "歌曲" });
  const [first, second, third] = ["晴天", "以父之名", "Lantern Light"].map(rowOf);
  const selected = () => [first, second, third].map((row) => row.getAttribute("aria-selected"));
  grid.focus();
  await user.keyboard("{ArrowDown}{ArrowDown}{Shift>}{F10}{/Shift}");
  expect(grid).toHaveAttribute("aria-activedescendant", second.id);
  expect(selected()).toEqual(["false", "true", "false"]);
  await waitFor(() => expect(screen.getByRole("menuitem", { name: "播放" })).toHaveFocus());
  await user.keyboard("{Escape}");
  await waitFor(() => expect(grid).toHaveFocus());
  await user.keyboard("{Enter}");
  expect(played).toEqual([expect.stringContaining("file%3Aa2/stream")]);
  await user.keyboard("{Control>}{ArrowRight}{/Control}");
  expect(played.at(-1)).toContain("file%3Ab1/stream");
  await user.keyboard("{Control>}{ArrowLeft}{/Control}");
  expect(played.at(-1)).toContain("file%3Aa2/stream");

  // Space is the player's until a song is reached with the keyboard.
  fireEvent.click(first);
  fireEvent.click(third, { ctrlKey: true });
  await user.keyboard(" ");
  expect(played).toHaveLength(4);
  expect(selected()).toEqual(["true", "false", "true"]);
  await user.keyboard("{Home} ");
  expect(played).toHaveLength(4);
  expect(selected()).toEqual(["true", "false", "false"]);
  await user.keyboard("{Control>}a{/Control}");
  expect(selected()).toEqual(["true", "true", "true"]);
});

it("shows a song's details by keyboard, and leaves Escape in another app to that app", async () => {
  const user = userEvent.setup();
  await openMusic({ tracks: [{ ...library[0], folder: "音乐/叶惠美" }] });
  const grid = screen.getByRole("grid", { name: "歌曲" });
  grid.focus();
  await user.keyboard("{Shift>}{F10}{/Shift}");
  (await screen.findByRole("menuitem", { name: "歌曲信息" })).focus();
  await user.keyboard("{Enter}");
  const info = screen.getByRole("dialog", { name: "歌曲信息" });
  expect(info).toHaveFocus();
  expect(within(info).getByText("晴天")).toBeVisible();
  expect(within(info).getByText("共享空间 / 音乐/叶惠美 / file:a1.flac")).toBeVisible();

  screen.getByRole("button", { name: "另一个应用" }).focus();
  await user.keyboard("{Escape}");
  expect(info).toBeVisible();
  within(info).getByRole("button", { name: "完成" }).focus();
  await user.keyboard("{Escape}");
  expect(info).not.toBeInTheDocument();
  expect(grid).toHaveFocus();
});

it.each([
  { narrow: false, modifier: { ctrlKey: true } },
  { narrow: true, modifier: { metaKey: true } },
])("opens its search on the browser's find shortcut (narrow window: $narrow)", async ({ narrow, modifier }) => {
  const { container } = await openMusic();
  const sidebar = within(screen.getByRole("navigation", { name: "音乐导航" })).getByRole("searchbox");
  if (narrow) {
    // jsdom applies no container query: hide the sidebar's field and show the inline one by hand.
    sidebar.closest("label")!.style.display = "none";
    vi.spyOn(sidebar, "focus").mockImplementation(() => undefined);
    const style = document.createElement("style");
    style.textContent = `.${styles.muSearchInline} { display: flex; }`;
    container.append(style);
  }
  const grid = screen.getByRole("grid", { name: "歌曲" });
  grid.focus();
  expect(fireEvent.keyDown(grid, { key: "f", ...modifier, shiftKey: true })).toBe(true);
  expect(fireEvent.keyDown(grid, { key: "f", ...modifier })).toBe(false);
  const field = narrow ? await within(screen.getByRole("main")).findByRole("searchbox") : sidebar;
  await waitFor(() => expect(field).toHaveFocus());
});

it("sends no change that was still waiting when the session ended", async () => {
  const expired = deferred();
  const gate = deferred<boolean>();
  const ended = vi.fn(() => setSession());
  onTestFinished(onSessionEnded(ended));
  onTestFinished(setWriteGate((_, path) => (path.includes("/favorites/") ? gate.promise : Promise.resolve(true))));
  const write = vi.spyOn(api, "setFavorite");
  const favorites = musicFavorites();
  await openMusic(
    {},
    ...favorites.handlers,
    http.get("/api/v1/music/playlists", async () => {
      await expired.promise;
      return new HttpResponse(null, { status: 401 });
    }),
  );
  fireEvent.click(await within(rowOf("晴天")).findByRole("button", { name: "收藏" }));
  expired.resolve();
  await waitFor(() => expect(ended).toHaveBeenCalledOnce());
  await act(async () => {
    gate.resolve(true);
    await expect(write.mock.results[0].value).rejects.toBeDefined();
  });
  expect(favorites.sent).toEqual([]);
});

it("shows no songs and scans nothing when the session ended before they arrived", async () => {
  const arrives = deferred();
  const ended = vi.fn(() => setSession());
  onTestFinished(onSessionEnded(ended));
  let scans = 0;
  server.use(...musicHandlers({ tracks: library }));
  server.use(
    http.get("/api/v1/music/playlists", () => new HttpResponse(null, { status: 401 })),
    http.get("/api/v1/music/tracks", async ({ response }) => {
      await arrives.promise;
      return response(200).json({ version: 1, items: library });
    }),
    http.post("/api/v1/music/library/scan", ({ response }) => {
      scans++;
      return response(202).json(musicStatus(library.length));
    }),
  );
  render(<MusicPanel userId="user:u1" />);
  await waitFor(() => expect(ended).toHaveBeenCalledOnce());
  await act(async () => arrives.resolve());
  await expect(screen.findByText("晴天", {}, { timeout: 200 })).rejects.toThrow(
    "Unable to find an element with the text: 晴天",
  );
  expect(scans).toBe(0);
});

it("gives the next member a window of their own", async () => {
  const { rerender } = await openMusic();
  chooseFromMenu("晴天", "播放");
  rerender(<MusicPanel userId="user:u2" />);
  await screen.findByText("晴天");
  expect(playerBar().getByText("选一首歌开始播放")).toBeVisible();
});

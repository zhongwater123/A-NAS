import { fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";

import { failsOnce, goTo, library, openMusic, playlist, setupMusicPanel, stamp } from "./testMusicPanel";

setupMusicPanel();

// What a member may do with a list, such as clearing it, waits until the list is known.
it.each([
  { part: "favorites", name: "收藏", at: "我的收藏", offers: /^(取消)?收藏$/ },
  { part: "recent", name: "播放记录", at: "最近播放", offers: "清空记录" },
  { part: "playlists", name: "歌单", at: "音乐库", offers: "新建歌单" },
  { part: "sources", name: "音乐文件夹", at: "音乐文件夹", offers: "保存并重新整理" },
])("shows the songs when $name cannot be read, and reads it again on request", async ({ part, name, at, offers }) => {
  const trackId = library[0].id;
  await openMusic(
    {
      favorites: [{ trackId, addedAt: stamp }],
      recent: [{ trackId, playedAt: stamp, plays: 1 }],
      playlists: [playlist("playlist:1", "夜跑", [trackId])],
    },
    failsOnce(part),
  );
  expect(screen.queryByRole("button", { name: offers })).toBeNull();
  await goTo(at);
  const retry = await screen.findByRole("button", { name: `重试读取${name}` });
  expect(screen.queryByRole("button", { name: offers })).toBeNull();
  fireEvent.click(retry);
  await waitFor(() => expect(retry).not.toBeInTheDocument());
  await goTo(at);
  expect((await screen.findAllByRole("button", { name: offers }))[0]).toBeEnabled();
});

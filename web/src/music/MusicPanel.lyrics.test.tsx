import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { http } from "../test/server";
import { audio, failure, openMusic, playerBar, playTo, rowOf, setupMusicPanel } from "./testMusicPanel";
import { track } from "./testTracks";

setupMusicPanel();

const songs = [
  track("file:l1", { title: "甲歌", lyrics: true, durationMs: 200_000 }),
  track("file:l2", { title: "乙歌", lyrics: true, durationMs: 200_000 }),
];
const text = (lines: string) => Response.json({ text: lines });
const stage = () => within(screen.getByRole("region", { name: "正在播放" }));
const line = (name: string) => stage().findByRole("button", { name });

// openLyrics plays the first song and shows its lyrics, which read answers for a track.
async function openLyrics(read: (trackId: string) => Response | Promise<Response>) {
  await openMusic(
    { tracks: songs },
    http.get("/api/v1/music/tracks/{trackId}/lyrics", ({ params }) => read(params.trackId)),
  );
  fireEvent.doubleClick(rowOf("甲歌"));
  fireEvent.click(playerBar().getByRole("button", { name: "歌词" }));
}

it("follows the music line by line, except while the listener reads on their own", async () => {
  const user = userEvent.setup();
  const lyrics = deferred();
  await openLyrics(async () => {
    await lyrics.promise;
    return text("[00:01.00]第一句\n[00:05.00]第二句\n[00:10.00]第三句");
  });
  expect(stage().getByText("正在载入歌词…")).toBeVisible();
  lyrics.resolve();
  const first = await line("第一句");
  const list = first.closest("p")!.parentElement!;
  const scrollTo = vi.fn();
  list.scrollTo = scrollTo;
  const sings = async (name: string) => expect(await line(name)).toHaveAttribute("aria-current", "true");

  playTo(6);
  await sings("第二句");
  expect(scrollTo).toHaveBeenCalledTimes(1);

  // A line held with the keyboard stays in view, also after it was sought.
  first.focus();
  playTo(11);
  await sings("第三句");
  await user.keyboard("{Enter}");
  expect(audio().currentTime).toBe(1);
  await sings("第一句");
  playTo(6);
  expect(scrollTo).toHaveBeenCalledTimes(1);

  await user.click(first);
  expect(audio().currentTime).toBe(1);
  expect(scrollTo).toHaveBeenCalledTimes(2);

  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  fireEvent.wheel(list);
  playTo(6);
  await sings("第二句");
  expect(scrollTo).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(now + 4000);
  playTo(11);
  expect(scrollTo).toHaveBeenCalledTimes(3);
});

it("closes on Escape or its button and returns the focus, but not on Escape in another app", async () => {
  const user = userEvent.setup();
  await openLyrics(() => text("[00:01.00]第一句"));
  await line("第一句");
  screen.getByRole("button", { name: "另一个应用" }).focus();
  await user.keyboard("{Escape}");
  // A click on the title keeps Escape in this view.
  await user.click(stage().getByRole("heading", { name: "甲歌" }));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("region", { name: "正在播放" })).toBeNull();
  expect(playerBar().getByRole("button", { name: "歌词" })).toHaveFocus();

  const cover = playerBar().getByRole("button", { name: "打开正在播放" });
  await user.click(cover);
  await user.click(stage().getByRole("button", { name: "收起正在播放" }));
  expect(screen.queryByRole("region", { name: "正在播放" })).toBeNull();
  expect(cover).toHaveFocus();
});

it("keeps lyrics through a failed reread, but not after they are gone or refused", async () => {
  const replies = [failure(503), text("[00:01.00]第一句"), failure(503), failure(404, "not_found"), failure(403)];
  await openLyrics(() => replies.shift()!);
  const readAgain = () => fireEvent.click(stage().getByRole("button", { name: "重新读取歌词" }));
  expect(await stage().findByText("歌词暂时无法读取")).toBeVisible();
  readAgain();
  expect(await line("第一句")).toBeVisible();
  readAgain();
  expect(await stage().findByText("歌词未能更新，显示的是上次读取的内容。")).toBeVisible();
  expect(await line("第一句")).toBeVisible();
  readAgain();
  expect(await stage().findByText("暂无歌词")).toBeVisible();
  expect(stage().queryByRole("button", { name: "第一句" })).toBeNull();
  readAgain();
  expect(await stage().findByText("无法读取这首歌的歌词")).toBeVisible();
});

it("never shows lyrics that arrive late under the next song", async () => {
  const late = deferred();
  await openLyrics(async (trackId) => {
    if (trackId === songs[0].id) await late.promise;
    return text(trackId === songs[0].id ? "[00:01.00]甲的词" : "[00:01.00]乙的词");
  });
  fireEvent.click(playerBar().getByRole("button", { name: "下一首" }));
  await waitFor(() => expect(stage().getByRole("heading", { name: "乙歌" })).toBeVisible());
  await act(async () => late.resolve());
  expect(await line("乙的词")).toBeVisible();
  expect(stage().queryByText("甲的词")).toBeNull();
});

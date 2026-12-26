import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();

it.each([false, true])("verifies a lost playback receipt without replay, committed=%s", async (committed) => {
  localStorage.clear();
  const id = "user:recordRecovery";
  setSession(session({ id, username: "member", role: "member" }, { csrfToken: "fixture" }));
  const song = track("unconfirmed-play", { title: "Unconfirmed play", durationMs: 200_000 });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  let reads = 0;
  let posts = 0;
  const { promise: held, resolve: release } = deferred();
  let items: { trackId: string; playedAt: string; plays: number }[] = [];
  server.use(...musicHandlers({ tracks: [song] }));
  server.use(
    http.get("*/api/v1/music/recent", () => {
      reads++;
      return HttpResponse.json({ items });
    }),
    http.post("*/api/v1/music/plays", async () => {
      posts++;
      await held;
      if (committed) items = [{ trackId: song.id, playedAt: "2026-12-18T05:01:00Z", plays: 1 }, ...items];
      return HttpResponse.json({ message: "fixture unavailable" }, { status: 503 });
    }),
  );
  try {
    render(<MusicPanel userId={id} />);
    fireEvent.doubleClick(await screen.findByText(song.title));
    await waitFor(() => expect(play).toHaveBeenCalledOnce());
    const audio = play.mock.contexts[0] as HTMLMediaElement;
    fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
    expect(await screen.findByText("还没有播放记录")).toBeInTheDocument();
    act(() => {
      for (let seconds = 1; seconds <= 10; seconds++) {
        audio.currentTime = seconds;
        fireEvent.timeUpdate(audio);
      }
    });
    await waitFor(() => expect(posts).toBe(1));
    await waitFor(() => expect(screen.getAllByText(song.title)).toHaveLength(2));
    expect(reads).toBe(1);
    release();
    await waitFor(() => expect(reads).toBe(2));
    await waitFor(() => {
      if (committed) expect(screen.getAllByText(song.title)).toHaveLength(2);
      else expect(screen.getAllByText(song.title)).toHaveLength(1);
    });
    expect(posts).toBe(1);
    expect(reads).toBe(2);
  } finally {
    release();
    play.mockRestore();
  }
});

it("does not admit favorite gestures using an incomplete opening receipt", async () => {
  const id = "user:favoriteReceipt";
  localStorage.clear();
  setSession(session({ id, username: "member", role: "member" }, { csrfToken: "fixture" }));
  const song = track("incomplete-favorite", { title: "Favorite receipt" });
  let reads = 0;
  let writes = 0;
  server.use(...musicHandlers({ tracks: [song] }));
  server.use(
    http.get("*/api/v1/music/favorites", () =>
      ++reads === 1
        ? HttpResponse.json({ items: [] }, { status: 206 })
        : HttpResponse.json({ items: [{ trackId: song.id, addedAt: "2026-12-18T05:00:00Z" }] }),
    ),
    http.put("*/api/v1/music/favorites/:trackId", () => {
      writes++;
      return new HttpResponse(null, { status: 204 });
    }),
    http.delete("*/api/v1/music/favorites/:trackId", () => {
      writes++;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  render(<MusicPanel userId={id} />);
  await screen.findByText(song.title);
  fireEvent.click(screen.getByRole("button", { name: "我的收藏" }));
  const retry = await screen.findByRole("button", { name: "重试读取收藏" });
  expect(screen.queryByRole("button", { name: "收藏" })).toBeNull();
  expect(screen.queryByRole("button", { name: "取消收藏" })).toBeNull();
  expect(reads).toBe(1);
  expect(writes).toBe(0);
  fireEvent.click(retry);
  const remove = await screen.findByRole("button", { name: "取消收藏" });
  expect(reads).toBe(2);
  expect(writes).toBe(0);
  fireEvent.click(remove);
  await waitFor(() => expect(writes).toBe(1));
  expect(reads).toBe(2);
});

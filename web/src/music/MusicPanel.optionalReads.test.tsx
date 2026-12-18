import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();

it.each(["favorites", "recent", "playlists"])("keeps core tracks when optional %s fails", async (endpoint) => {
  const id = "user:optional";
  localStorage.clear();
  setSession(session({ id, username: "optional", role: "member" }, { csrfToken: "fixture" }));
  const song = track("direct", { title: "Optional readiness fixture" });
  server.use(...musicHandlers({ tracks: [song] }));
  let reads = 0;
  server.use(
    http.get("*/api/v1/music/" + endpoint, () => {
      if (++reads === 1) return HttpResponse.json({ message: "fixture unavailable" }, { status: 503 });
      return HttpResponse.json({ items: [] });
    }),
  );
  render(<MusicPanel userId={id} />);
  const result = await Promise.race([
    screen.findByText(song.title).then(() => "track"),
    screen.findByRole("heading", { name: "音乐库暂时打不开" }).then(() => "whole library unavailable"),
  ]);
  expect(result).toBe("track");
  const name = endpoint === "favorites" ? "收藏" : endpoint === "recent" ? "最近播放" : "歌单";
  if (endpoint !== "playlists") {
    fireEvent.click(screen.getByRole("button", { name: endpoint === "favorites" ? "我的收藏" : name }));
  }
  const retry = await screen.findByRole("button", { name: "重试读取" + name });
  expect(reads).toBe(1);
  fireEvent.click(retry);
  await waitFor(() => expect(retry).not.toBeInTheDocument());
  expect(reads).toBe(2);
  expect(screen.queryByRole("heading", { name: "音乐库暂时打不开" })).toBeNull();
});

it.each([
  { hold: true, confirmed: true, expectedReads: 2 },
  { hold: true, confirmed: false, expectedReads: 1 },
  { hold: false, confirmed: true, expectedReads: 1 },
])(
  "reconciles only an overlapping and confirmed play ($hold/$confirmed)",
  async ({ hold, confirmed, expectedReads }) => {
    const id = "user:recentRace";
    localStorage.clear();
    setSession(session({ id, username: "race", role: "member" }, { csrfToken: "fixture" }));
    const song = track("race-song", { title: "Recorded during pending reads", durationMs: 200_000 });
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    let reads = 0;
    let plays = 0;
    let release!: () => void;
    const old = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(...musicHandlers({ tracks: [song] }));
    server.use(
      http.get("*/api/v1/music/recent", async () => {
        if (++reads === 1) {
          if (hold) await old;
          return HttpResponse.json({ items: [] });
        }
        return HttpResponse.json({ items: [{ trackId: song.id, playedAt: "2026-12-18T05:00:00Z", plays }] });
      }),
      http.post("*/api/v1/music/plays", () => {
        plays++;
        return confirmed
          ? new HttpResponse(null, { status: 204 })
          : HttpResponse.json({ message: "rejected" }, { status: 404 });
      }),
    );
    try {
      render(<MusicPanel userId={id} />);
      fireEvent.doubleClick(await screen.findByText(song.title));
      await waitFor(() => expect(play).toHaveBeenCalledOnce());
      const audio = play.mock.contexts[0] as HTMLMediaElement;
      expect(reads).toBe(1);
      fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
      if (hold) expect(screen.getByText("正在读取最近播放")).toBeInTheDocument();
      else expect(await screen.findByText("还没有播放记录")).toBeInTheDocument();
      act(() => {
        for (let seconds = 1; seconds <= 10; seconds++) {
          audio.currentTime = seconds;
          fireEvent.timeUpdate(audio);
        }
      });
      await waitFor(() => expect(plays).toBe(1));
      if (expectedReads > 1) await waitFor(() => expect(reads).toBe(expectedReads));
      release();
      expect(await screen.findByRole("heading", { name: "最近播放" })).toBeInTheDocument();
      if (confirmed) {
        await waitFor(() => expect(screen.getAllByText(song.title)).toHaveLength(2));
        expect(screen.queryByText("还没有播放记录")).toBeNull();
      } else expect(await screen.findByText("还没有播放记录")).toBeInTheDocument();
      expect(reads).toBe(expectedReads);
      expect(plays).toBe(1);
    } finally {
      release();
      play.mockRestore();
    }
  },
);

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { AudioFixture, audios } from "./testAudio";
import { track } from "./testTracks";

sizedScrollers();

it.each([
  [true, false],
  [false, false],
  [true, true],
  [false, true],
])(
  "stops a failed stream when changing sources blocks its automatic skip (error before save %s, native pause %s)",
  async (before, nativePause) => {
    const id = "user:source-media";
    localStorage.clear();
    setSession(session({ id, username: "source", role: "member" }, { csrfToken: "fixture" }));
    audios.length = 0;
    vi.stubGlobal("Audio", AudioFixture);
    const a = track("file:source-a", { title: "Source song A", durationMs: 200_000 });
    const b = track("file:source-b", { title: "Source song B" });
    const catalog = deferred();
    let reads = 0,
      scans = 0,
      saves = 0,
      plays = 0;
    server.use(...musicHandlers({ tracks: [a, b] }));
    server.use(
      http.get("/api/v1/music/tracks", async ({ response }) => {
        if (++reads === 1) return response(200).json({ version: 1, items: [a, b] });
        await catalog.promise;
        return response(200).json({ version: 2, items: [a, b] });
      }),
      http.put("/api/v1/music/sources", ({ response }) => {
        saves++;
        return response(200).json({
          custom: false,
          items: [{ spaceId: "space:shared", spaceKind: "shared", path: "" }],
        });
      }),
      http.post("/api/v1/music/plays", ({ response }) => {
        plays++;
        return response(204).empty();
      }),
      http.post("/api/v1/music/library/scan", ({ response }) => {
        scans++;
        return response(202).json(musicStatus(2, { version: scans === 1 ? 1 : 2 }));
      }),
    );
    const player = () => screen.getByRole("contentinfo", { name: "播放控制" });
    const mounted = render(<MusicPanel userId={id} />);
    try {
      fireEvent.doubleClick(await screen.findByText(a.title));
      await waitFor(() => expect(audios[0]?.play).toHaveBeenCalledOnce());
      expect(within(player()).getByRole("button", { name: "暂停" })).toBeEnabled();
      expect(audios[0].src).toContain("source-a");
      act(() => {
        audios[0].currentTime = 37;
        audios[0].dispatchEvent(new Event("timeupdate"));
      });
      fireEvent.click(screen.getByRole("button", { name: "音乐文件夹" }));
      const dialog = within(await screen.findByRole("dialog", { name: "音乐文件夹" }));
      const fail = () =>
        act(() => {
          audios[0].dispatchEvent(new Event("error"));
          if (nativePause) audios[0].pause();
        });
      if (before) fail();
      fireEvent.click(dialog.getByRole("button", { name: "保存并重新整理" }));
      await waitFor(() => expect(saves).toBe(1));
      await waitFor(() => expect(reads).toBeGreaterThanOrEqual(2));
      expect(await screen.findByText("正在读取新文件夹的歌曲")).toBeVisible();
      if (!before) fail();
      // Let the normal automatic skip fire while old-catalog admission is blocked.
      await act(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, 1300));
      });
      expect(audios[0].play).toHaveBeenCalledOnce();
      expect(audios[0].src).toContain("source-a");
      expect(audios[0].currentTime).toBe(37);
      expect(JSON.parse(localStorage.getItem(`a-nas.music.${id}.player`)!)).toMatchObject({
        queue: [a.id, b.id],
        index: 0,
      });
      const stoppedWhilePending = !within(player()).queryByRole("button", { name: "暂停" });
      const pendingPlay = within(player()).queryByRole("button", { name: "播放" });
      if (pendingPlay) fireEvent.click(pendingPlay);
      expect(audios[0].play).toHaveBeenCalledOnce();
      expect(audios[0].src).toContain("source-a");
      catalog.resolve();
      await waitFor(() => expect(within(screen.getByRole("grid", { name: "歌曲" })).getByText(a.title)).toBeVisible());
      expect(within(player()).queryByRole("button", { name: "暂停" })).not.toBeInTheDocument();
      expect(stoppedWhilePending).toBe(true);
      expect(audios[0].currentTime).toBe(37);
      expect(within(player()).getByRole("button", { name: "播放" })).toBeEnabled();
      expect(audios[0].play).toHaveBeenCalledOnce();
      fireEvent.click(within(player()).getByRole("button", { name: "播放" }));
      await waitFor(() => expect(audios[0].play).toHaveBeenCalledTimes(2));
      expect(audios[0].src).toContain("source-a");
      expect(scans).toBe(2);
      expect(plays).toBe(0);
    } finally {
      catalog.resolve();
      mounted.unmount();
      vi.unstubAllGlobals();
    }
  },
  10000,
);

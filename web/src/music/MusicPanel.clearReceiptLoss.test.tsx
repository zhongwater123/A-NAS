import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse } from "msw";
import { expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { http, server } from "../test/server";
import * as musicAPI from "./api";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();

it("reads the current history after a lost clear receipt without a concurrent play", async () => {
  const id = "user:clear-receipt-loss";
  localStorage.clear();
  setSession(session({ id, username: "fixture", role: "member" }, { csrfToken: "fixture" }));
  const song = track("file:history-old", { title: "Old history song" });
  let entries = [{ trackId: song.id, playedAt: "2026-12-18T05:00:00Z", plays: 1 }];
  let reads = 0;
  let deletes = 0;
  let plays = 0;
  let scans = 0;
  server.use(...musicHandlers({ tracks: [song] }));
  server.use(
    http.get("/api/v1/music/recent", ({ response }) => {
      reads++;
      return response(200).json({ items: entries });
    }),
    http.delete("/api/v1/music/recent", ({ response }) => {
      deletes++;
      entries = [];
      return response.untyped(HttpResponse.error());
    }),
    http.post("/api/v1/music/plays", ({ response }) => {
      plays++;
      return response(204).empty();
    }),
    http.post("/api/v1/music/library/scan", ({ response }) => {
      scans++;
      return response(202).json(musicStatus(1));
    }),
  );
  const clear = vi.spyOn(musicAPI, "clearRecent");
  const mounted = render(<MusicPanel userId={id} />);
  try {
    await screen.findByText(song.title);
    fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
    expect(await screen.findByText(song.title)).toBeVisible();
    expect(reads).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "清空记录" }));
    fireEvent.click(await screen.findByRole("button", { name: "清空" }));
    await waitFor(() => expect(deletes).toBe(1));
    expect(entries).toEqual([]);
    expect(clear).toHaveBeenCalledOnce();
    await expect(clear.mock.results[0].value).rejects.toMatchObject({ status: 0, code: "network_error" });
    // The response is lost, but the observed current history is authoritative.
    // There is no concurrent play to request a read on the clear's behalf.
    await waitFor(() => expect(reads).toBe(2));
    expect(await screen.findByText("还没有播放记录")).toBeVisible();
    expect(screen.queryByText(song.title)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "清空记录" })).not.toBeInTheDocument();
    expect([reads, deletes, plays, scans]).toEqual([2, 1, 0, 1]);
  } finally {
    mounted.unmount();
    clear.mockRestore();
    setSession();
  }
});

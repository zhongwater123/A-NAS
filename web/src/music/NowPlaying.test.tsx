import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse } from "msw";
import { afterEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { apiError, http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();
afterEach(() => vi.restoreAllMocks());

function start(firstHasLyrics = true) {
  setSession(session({ id: "user:u1", username: "u1", role: "member" }, { csrfToken: "csrf" }));
  window.localStorage.clear();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  server.use(
    ...musicHandlers({
      tracks: [
        track("first", { title: "First track", lyrics: firstHasLyrics }),
        track("second", { title: "Second track", lyrics: true }),
      ],
    }),
  );
  render(<MusicPanel userId="user:u1" />);
}

async function open() {
  fireEvent.doubleClick(await screen.findByText("First track"));
  fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
}

it("cancels lyrics requests on a track switch and on close, and rereads on reopen", async () => {
  start();
  let deliver: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    deliver = resolve;
  });
  const requests: { id: string; signal: AbortSignal }[] = [];
  server.use(
    http.get("/api/v1/music/tracks/{trackId}/lyrics", async ({ params, request, response }) => {
      requests.push({ id: params.trackId, signal: request.signal });
      const obsolete = requests.length < 3;
      if (obsolete) await held;
      return response(200).json({ text: obsolete ? "Obsolete text" : "Fresh second lyrics" });
    }),
  );
  try {
    await open();
    await waitFor(() => expect(requests).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "下一首" }));
    await waitFor(() => expect(requests).toHaveLength(2));
    const switched = requests[0].signal.aborted;
    fireEvent.click(screen.getByRole("button", { name: "收起正在播放" }));
    const closed = requests[1].signal.aborted;
    fireEvent.click(screen.getByRole("button", { name: "歌词" }));
    expect(await screen.findByText("Fresh second lyrics")).toBeInTheDocument();
    await act(async () => {
      deliver();
      await held;
    });
    expect(requests.map(({ id }) => id)).toEqual(["first", "second", "second"]);
    expect([switched, closed]).toEqual([true, true]);
    expect(screen.queryByText("Obsolete text")).not.toBeInTheDocument();
  } finally {
    deliver();
  }
});

it("keeps an absent lyric distinct from a failure and retries with one read only", async () => {
  start(false);
  const reads: string[] = [];
  server.use(
    http.get("/api/v1/music/tracks/{trackId}/lyrics", ({ params, response }) => {
      reads.push(params.trackId);
      if (reads.length === 1) return HttpResponse.json(apiError("unavailable"), { status: 503 });
      return response(404).json(apiError("not_found"));
    }),
  );
  await open();
  expect(screen.getByText("暂无歌词")).toBeInTheDocument();
  expect(reads).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "下一首" }));
  expect(await screen.findByText("歌词暂时无法读取")).toBeInTheDocument();
  expect(reads).toEqual(["second"]);
  fireEvent.click(screen.getByRole("button", { name: "重试读取歌词" }));
  expect(await screen.findByText("暂无歌词")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "重试读取歌词" })).not.toBeInTheDocument();
  expect(reads).toEqual(["second", "second"]);
});

it("refreshes the same track's lyrics only when the catalog publishes a new version", async () => {
  start();
  let version = 1;
  const reads: number[] = [];
  const items = [track("first", { title: "First track", lyrics: true })];
  const scanning = { state: "scanning", phase: "reading", done: 0, total: 1 } as const;
  server.use(
    http.get("/api/v1/music/tracks", ({ response }) => response(200).json({ version, items })),
    http.post("/api/v1/music/library/scan", ({ response }) =>
      response(202).json(musicStatus(1, { version: 1, scan: scanning })),
    ),
    http.get("/api/v1/music/library", ({ response }) =>
      response(200).json(version === 1 ? musicStatus(1, { scan: scanning }) : musicStatus(1, { version })),
    ),
    http.get("/api/v1/music/tracks/{trackId}/lyrics", ({ response }) => {
      reads.push(version);
      return response(200).json({ text: version === 1 ? "Original lyrics" : "Edited lyrics" });
    }),
  );
  await open();
  expect(await screen.findByText("Original lyrics")).toBeInTheDocument();
  fireEvent.focus(window);
  expect(reads).toEqual([1]);
  version = 2;
  expect(await screen.findByText("Edited lyrics")).toBeInTheDocument();
  expect(screen.queryByText("Original lyrics")).not.toBeInTheDocument();
  expect(reads).toEqual([1, 2]);
});

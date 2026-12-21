import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

sizedScrollers();
it.each([
  [true, false, 204, false],
  [true, true, 204, false],
  [true, false, 202, false],
  [true, true, 202, false],
  [true, false, 204, true],
  [false, false, 204, false],
])(
  "reconciles overlapping clear and playback (clear first: %s, retry: %s, status: %s, source change: %s)",
  async (clearFirst, retry, status, sourceChange) => {
    localStorage.clear();
    const id = "user:clearRace";
    setSession(session({ id, username: "race", role: "member" }, { csrfToken: "fixture" }));
    const song = track("new-play", { title: "After clear", durationMs: 200_000 });
    const old = track("old-play", { title: "Before clear" });
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    let reads = 0;
    let deletes = 0;
    let posts = 0;
    let items = [{ trackId: old.id, playedAt: "2026-12-18T05:00:00Z", plays: 1 }];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sourcesSaved = false;
    server.use(...musicHandlers({ tracks: [song, old] }));
    if (sourceChange) {
      server.use(
        http.get("*/api/v1/music/tracks", () =>
          HttpResponse.json({ version: sourcesSaved ? 2 : 1, items: [song, old] }),
        ),
        http.post("*/api/v1/music/library/scan", () =>
          HttpResponse.json({ ...musicStatus(2), version: sourcesSaved ? 2 : 1 }, { status: 202 }),
        ),
      );
    }
    server.use(
      http.get("*/api/v1/music/recent", () => {
        reads++;
        if (reads === 2 && retry) return HttpResponse.json({ message: "fixture unavailable" }, { status: 503 });
        return HttpResponse.json({ items });
      }),
      http.delete("*/api/v1/music/recent", async () => {
        deletes++;
        if (clearFirst) items = [];
        await held;
        if (!clearFirst) items = [];
        return new HttpResponse(null, { status });
      }),
      http.put("*/api/v1/music/sources", () => {
        sourcesSaved = true;
        return HttpResponse.json({ custom: false, items: [] });
      }),
      http.post("*/api/v1/music/plays", () => {
        posts++;
        items = [{ trackId: song.id, playedAt: "2026-12-18T05:01:00Z", plays: 1 }];
        return new HttpResponse(null, { status: 204 });
      }),
    );
    try {
      render(<MusicPanel userId={id} />);
      fireEvent.doubleClick(await screen.findByText(song.title));
      await waitFor(() => expect(play).toHaveBeenCalledOnce());
      const audio = play.mock.contexts[0] as HTMLMediaElement;
      fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
      fireEvent.click(await screen.findByRole("button", { name: "清空记录" }));
      fireEvent.click(await screen.findByRole("button", { name: "清空" }));
      await waitFor(() => expect(deletes).toBe(1));
      act(() => {
        for (let seconds = 1; seconds <= 10; seconds++) {
          audio.currentTime = seconds;
          fireEvent.timeUpdate(audio);
        }
      });
      await waitFor(() => expect(posts).toBe(1));
      expect(reads).toBe(1);
      if (sourceChange) {
        fireEvent.click(screen.getByRole("button", { name: "音乐文件夹" }));
        const dialog = within(await screen.findByRole("dialog", { name: "音乐文件夹" }));
        fireEvent.click(dialog.getByRole("button", { name: "保存并重新整理" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "音乐文件夹" })).toBeNull());
      }
      release();
      await waitFor(() => expect(reads).toBe(2));
      if (sourceChange) fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
      if (retry) {
        if (status !== 204)
          expect(await screen.findByText("清空结果未确认，也未能读取最新播放记录。")).toBeInTheDocument();
        for (const close of screen.queryAllByRole("button", { name: "关闭提示" })) fireEvent.click(close);
        expect(screen.queryByRole("button", { name: "清空记录" })).toBeNull();
        fireEvent.click(await screen.findByRole("button", { name: "重新读取" }));
        await waitFor(() => expect(reads).toBe(3));
      }
      if (sourceChange) {
        expect(sourcesSaved).toBe(true);
        expect(await screen.findByRole("heading", { name: "最近播放" })).toBeInTheDocument();
        expect(await screen.findByRole("row", { name: /After clear/ })).toBeInTheDocument();
      } else if (clearFirst) {
        await waitFor(() => expect(screen.getAllByText(song.title)).toHaveLength(2));
      } else {
        expect(await screen.findByText("还没有播放记录")).toBeInTheDocument();
      }
      expect(screen.queryByText(old.title)).not.toBeInTheDocument();
      expect(reads).toBe(retry ? 3 : 2);
      expect(posts).toBe(1);
      expect(deletes).toBe(1);
    } finally {
      release();
      play.mockRestore();
    }
  },
);

it("does not publish a held Clear read over playback that starts later", async () => {
  localStorage.clear();
  const id = "user:clearHeldRead";
  setSession(session({ id, username: "race", role: "member" }, { csrfToken: "fixture" }));
  const song = track("new-play", { title: "After clear", durationMs: 200_000 });
  const old = track("old-play", { title: "Before clear" });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  let reads = 0;
  let deletes = 0;
  let posts = 0;
  let items = [{ trackId: old.id, playedAt: "2026-12-18T05:00:00Z", plays: 1 }];
  let releaseRead!: () => void;
  let releasePost!: () => void;
  let finishedOldRead!: () => void;
  let oldReadSignal: AbortSignal | undefined;
  const heldRead = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  const heldPost = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  const olderSettled = new Promise<void>((resolve) => {
    finishedOldRead = resolve;
  });
  server.use(...musicHandlers({ tracks: [song, old] }));
  server.use(
    http.get("*/api/v1/music/recent", async ({ request }) => {
      reads++;
      if (reads === 2) {
        oldReadSignal = request.signal;
        const snapshot = items;
        await heldRead;
        finishedOldRead();
        return HttpResponse.json({ items: snapshot });
      }
      return HttpResponse.json({ items });
    }),
    http.delete("*/api/v1/music/recent", () => {
      deletes++;
      items = [];
      return new HttpResponse(null, { status: 204 });
    }),
    http.post("*/api/v1/music/plays", async () => {
      posts++;
      await heldPost;
      items = [{ trackId: song.id, playedAt: "2026-12-18T05:01:00Z", plays: 1 }];
      return new HttpResponse(null, { status: 204 });
    }),
  );
  try {
    render(<MusicPanel userId={id} />);
    fireEvent.doubleClick(await screen.findByText(song.title));
    await waitFor(() => expect(play).toHaveBeenCalledOnce());
    const audio = play.mock.contexts[0] as HTMLMediaElement;
    fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
    fireEvent.click(await screen.findByRole("button", { name: "清空记录" }));
    fireEvent.click(await screen.findByRole("button", { name: "清空" }));
    await waitFor(() => expect(oldReadSignal).toBeDefined());
    act(() => {
      for (let seconds = 1; seconds <= 10; seconds++) {
        audio.currentTime = seconds;
        fireEvent.timeUpdate(audio);
      }
    });
    await waitFor(() => expect(posts).toBe(1));
    expect(oldReadSignal?.aborted).toBe(true);
    await act(async () => {
      releaseRead();
      await olderSettled;
    });
    expect(reads).toBe(2);
    expect(screen.getAllByText(song.title)).toHaveLength(2);
    releasePost();
    await waitFor(() => expect(reads).toBe(3));
    await waitFor(() => expect(screen.queryByText(old.title)).not.toBeInTheDocument());
    expect(screen.getAllByText(song.title)).toHaveLength(2);
    expect(deletes).toBe(1);
    expect(posts).toBe(1);
  } finally {
    releaseRead();
    releasePost();
    play.mockRestore();
  }
});

it("does not begin a Recent read-back after its music window unmounts", async () => {
  localStorage.clear();
  const id = "user:clearClosed";
  setSession(session({ id, username: "closed", role: "member" }, { csrfToken: "fixture" }));
  const old = track("old-closed", { title: "Before close" });
  let reads = 0;
  let deletes = 0;
  let release!: () => void;
  let finish!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  server.use(...musicHandlers({ tracks: [old] }));
  server.use(
    http.get("*/api/v1/music/recent", () => {
      reads++;
      return HttpResponse.json({ items: [{ trackId: old.id, playedAt: "2026-12-18T05:00:00Z", plays: 1 }] });
    }),
    http.delete("*/api/v1/music/recent", async () => {
      deletes++;
      await hold;
      finish();
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const view = render(<MusicPanel userId={id} />);
  try {
    await screen.findByText(old.title);
    fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
    fireEvent.click(await screen.findByRole("button", { name: "清空记录" }));
    fireEvent.click(await screen.findByRole("button", { name: "清空" }));
    await waitFor(() => expect(deletes).toBe(1));
    view.unmount();
    await act(async () => {
      release();
      await finished;
    });
    expect(reads).toBe(1);
    expect(deletes).toBe(1);
  } finally {
    release();
  }
});

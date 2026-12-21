import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  const name = endpoint === "favorites" ? "收藏" : endpoint === "recent" ? "播放记录" : "歌单";
  if (endpoint !== "playlists") {
    fireEvent.click(screen.getByRole("button", { name: endpoint === "favorites" ? "我的收藏" : "最近播放" }));
  }
  const retry = await screen.findByRole("button", { name: "重试读取" + name });
  expect(reads).toBe(1);
  fireEvent.click(retry);
  await waitFor(() => expect(retry).not.toBeInTheDocument());
  expect(reads).toBe(2);
  expect(screen.queryByRole("heading", { name: "音乐库暂时打不开" })).toBeNull();
});

// A play recorded before the opening read lands discards that read and reads
// again once the POST settles, whatever its receipt; a play after the read
// keeps the optimistic row and reads again only for an unconfirmed receipt.
it.each([
  { hold: true, confirmed: true, expectedReads: 2 },
  { hold: true, confirmed: false, expectedReads: 2 },
  { hold: false, confirmed: true, expectedReads: 1 },
])(
  "reconciles a play that overlaps the opening read ($hold/$confirmed)",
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
        return HttpResponse.json({
          items: confirmed ? [{ trackId: song.id, playedAt: "2026-12-18T05:00:00Z", plays }] : [],
        });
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
      if (hold) expect(screen.getByText("正在读取播放记录…")).toBeInTheDocument();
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

it.each([
  { endpoint: "favorites", navigation: "我的收藏", label: "收藏" },
  { endpoint: "recent", navigation: "最近播放", label: "播放记录" },
])("offers $label retry even when the verified catalog is empty", async ({ endpoint, navigation, label }) => {
  const id = "user:emptyCatalog";
  let reads = 0;
  let scans = 0;
  localStorage.clear();
  setSession(session({ id, username: "empty", role: "member" }, { csrfToken: "fixture" }));
  server.use(...musicHandlers({ tracks: [] }));
  server.use(
    http.get("*/api/v1/music/" + endpoint, () =>
      ++reads === 1
        ? HttpResponse.json({ message: "fixture unavailable" }, { status: 503 })
        : HttpResponse.json({ items: [] }),
    ),
    http.post("*/api/v1/music/library/scan", () => {
      scans++;
      return HttpResponse.json({ version: 1, tracks: 0, scan: { state: "idle", done: 0, total: 0 } }, { status: 202 });
    }),
  );
  render(<MusicPanel userId={id} />);
  await waitFor(() => expect(scans).toBe(1));
  fireEvent.click(screen.getByRole("button", { name: navigation }));
  const retry = await screen.findByRole("button", { name: "重试读取" + label });
  fireEvent.click(retry);
  await waitFor(() => expect(retry).not.toBeInTheDocument());
  expect(reads).toBe(2);
  expect(scans).toBe(1);
});

// Codex on #1286: a retry that finishes while a play's POST is pending may
// miss that play. The retry is withdrawn until the POST settles; then the
// window reads once, so the read cannot predate the play.
it("withholds the recent retry while a play's POST is pending, then reads once", async () => {
  const id = "user:recentRetry";
  localStorage.clear();
  setSession(session({ id, username: "race", role: "member" }, { csrfToken: "fixture" }));
  const song = track("retry-song", { title: "Recorded while retry reads", durationMs: 200_000 });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  let reads = 0;
  let plays = 0;
  let release!: () => void;
  const receipt = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(...musicHandlers({ tracks: [song] }));
  server.use(
    http.get("*/api/v1/music/recent", () => {
      if (++reads === 1) return HttpResponse.json({ message: "fixture unavailable" }, { status: 503 });
      return HttpResponse.json({ items: plays ? [{ trackId: song.id, playedAt: "2026-12-18T05:00:00Z", plays }] : [] });
    }),
    http.post("*/api/v1/music/plays", async () => {
      plays++;
      await receipt;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  try {
    render(<MusicPanel userId={id} />);
    fireEvent.doubleClick(await screen.findByText(song.title));
    await waitFor(() => expect(play).toHaveBeenCalledOnce());
    const audio = play.mock.contexts[0] as HTMLMediaElement;
    fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
    const retry = await screen.findByRole("button", { name: "重试读取播放记录" });
    act(() => {
      for (let seconds = 1; seconds <= 10; seconds++) {
        audio.currentTime = seconds;
        fireEvent.timeUpdate(audio);
      }
    });
    await waitFor(() => expect(plays).toBe(1));
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(screen.getByText("正在读取播放记录…")).toBeInTheDocument();
    expect(reads).toBe(1);
    release();
    await waitFor(() => expect(screen.getAllByText(song.title)).toHaveLength(2));
    expect(reads).toBe(2);
    expect(plays).toBe(1);
  } finally {
    release();
    play.mockRestore();
  }
});

it.each([
  [true, false, 204],
  [false, false, 204],
  [true, true, 204],
  [true, true, 202],
])(
  "reconciles overlapping clear and playback from the server (clear first: %s, retry: %s, status: %s)",
  async (clearFirst, retry, status) => {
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
    server.use(...musicHandlers({ tracks: [song, old] }));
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
      release();
      await waitFor(() => expect(reads).toBe(2));
      if (retry) {
        if (status !== 204)
          expect(await screen.findByText("清空结果未确认，也未能读取最新播放记录。")).toBeInTheDocument();
        fireEvent.click(await screen.findByRole("button", { name: "重新读取" }));
        await waitFor(() => expect(reads).toBe(3));
      }
      if (clearFirst) await waitFor(() => expect(screen.getAllByText(song.title)).toHaveLength(2));
      else expect(await screen.findByText("还没有播放记录")).toBeInTheDocument();
      expect(posts).toBe(1);
      expect(deletes).toBe(1);
    } finally {
      release();
      play.mockRestore();
    }
  },
);

it("reads recent history after an unexpected play receipt without resending playback", async () => {
  localStorage.clear();
  const id = "user:playUnconfirmed";
  setSession(session({ id, username: "race", role: "member" }, { csrfToken: "fixture" }));
  const song = track("unconfirmed-play", { title: "Unconfirmed play", durationMs: 200_000 });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  let reads = 0;
  let posts = 0;
  server.use(...musicHandlers({ tracks: [song] }));
  server.use(
    http.get("*/api/v1/music/recent", () => {
      reads++;
      return HttpResponse.json({ items: [] });
    }),
    http.post("*/api/v1/music/plays", () => {
      posts++;
      return new HttpResponse(null, { status: 202 });
    }),
  );
  try {
    render(<MusicPanel userId={id} />);
    fireEvent.doubleClick(await screen.findByText(song.title));
    await waitFor(() => expect(play).toHaveBeenCalledOnce());
    const audio = play.mock.contexts[0] as HTMLMediaElement;
    fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
    expect(await screen.findByText("还没有播放记录")).toBeInTheDocument();
    expect(reads).toBe(1);
    act(() => {
      for (let seconds = 1; seconds <= 10; seconds++) {
        audio.currentTime = seconds;
        fireEvent.timeUpdate(audio);
      }
    });
    await waitFor(() => expect(reads).toBe(2));
    expect(await screen.findByText("还没有播放记录")).toBeInTheDocument();
    expect(posts).toBe(1);
  } finally {
    play.mockRestore();
  }
});

it("refreshes recent history after a confirmed clear even when music folders were saved in the meantime", async () => {
  const id = "user:clearWhileSourcesSaved";
  localStorage.clear();
  setSession(session({ id, username: "race", role: "member" }, { csrfToken: "fixture" }));
  const song = track("before-clear", { title: "Before the source save" });
  let reads = 0;
  let deletes = 0;
  let saves = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let items = [{ trackId: song.id, playedAt: "2026-12-18T05:00:00Z", plays: 1 }];
  server.use(...musicHandlers({ tracks: [song] }));
  server.use(
    http.get("*/api/v1/music/tracks", () => HttpResponse.json({ version: saves + 1, items: [song] })),
    http.post("*/api/v1/music/library/scan", () =>
      HttpResponse.json(musicStatus(1, { version: saves + 1 }), { status: 202 }),
    ),
    http.get("*/api/v1/music/recent", () => {
      reads++;
      return HttpResponse.json({ items });
    }),
    http.delete("*/api/v1/music/recent", async () => {
      deletes++;
      items = [];
      await held;
      return new HttpResponse(null, { status: 204 });
    }),
    http.put("*/api/v1/music/sources", () => {
      saves++;
      return HttpResponse.json({ custom: false, items: [] });
    }),
  );
  try {
    render(<MusicPanel userId={id} />);
    await screen.findByText(song.title);
    fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
    fireEvent.click(await screen.findByRole("button", { name: "清空记录" }));
    fireEvent.click(await screen.findByRole("button", { name: "清空" }));
    await waitFor(() => expect(deletes).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "音乐文件夹" }));
    fireEvent.click(await screen.findByRole("button", { name: "保存并重新整理" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "音乐文件夹" })).toBeNull());
    expect(saves).toBe(1);
    expect(reads).toBe(1);
    release();
    await waitFor(() => expect(reads).toBe(2));
    fireEvent.click(screen.getByRole("button", { name: "最近播放" }));
    expect(await screen.findByText("还没有播放记录")).toBeInTheDocument();
    expect(deletes).toBe(1);
    expect(reads).toBe(2);
  } finally {
    release();
  }
});

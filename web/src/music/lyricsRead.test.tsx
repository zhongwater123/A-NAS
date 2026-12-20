import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { musicHandlers, musicStatus } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { apiError, http, server } from "../test/server";
import type { Track } from "./api";
import { MusicPanel } from "./MusicPanel";
import { track } from "./testTracks";

const account = "user:lyric-listener";
const lyricsPath = "/api/v1/music/tracks/{trackId}/lyrics";
const first = track("file:begin", { title: "合成的第一首", lyrics: true, durationMs: 180_000 });
const stage = () => within(screen.getByRole("region", { name: "正在播放" }));
const open = () => fireEvent.click(screen.getByRole("button", { name: "歌词" }));
const close = () => fireEvent.click(stage().getByRole("button", { name: "收起正在播放" }));
const reload = () => stage().getByRole("button", { name: "重新读取歌词" });
const lines = (name: string) => Response.json({ text: `[00:01.00]${name}\n[00:08.00]${name}第 2 句` });
const readError = (status: number) => Response.json(apiError("request_failed"), { status });

const started: string[] = [];
beforeAll(() => {
  HTMLElement.prototype.scrollTo ??= () => undefined;
});
beforeEach(() => {
  setSession(session({ id: account, role: "member" }, { csrfToken: "lyric-test" }));
  window.localStorage.clear();
  started.length = 0;
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    started.push(this.src);
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
});
afterEach(() => {
  setSession();
  vi.restoreAllMocks();
});
sizedScrollers();

function renderWindow(tracks: Track[], strict = false) {
  localStorage.setItem(
    `a-nas.music.${account}.player`,
    JSON.stringify({
      queue: tracks.map(({ id }) => id),
      index: 0,
      shuffle: false,
      repeat: "off",
      volume: 0.8,
      muted: false,
      position: 0,
    }),
  );
  const panel = <MusicPanel userId={account} />;
  return render(strict ? <StrictMode>{panel}</StrictMode> : panel);
}

async function openStage() {
  await waitFor(() => expect(screen.getByRole("button", { name: "歌词" })).toBeEnabled());
  open();
}

describe("歌词读取", () => {
  it("clears a pointer-follow exemption when focused lyrics are replaced in place", async () => {
    const audio: HTMLMediaElement[] = [];
    vi.mocked(HTMLMediaElement.prototype.play).mockImplementation(function (this: HTMLMediaElement) {
      audio.push(this);
      return Promise.resolve();
    });
    let reads = 0;
    server.use(
      ...musicHandlers({ tracks: [first] }),
      http.get(lyricsPath, () => lines(++reads === 1 ? "原有歌词" : "更新后的歌词")),
    );
    renderWindow([first]);
    await openStage();
    const focused = await stage().findByRole("button", { name: "原有歌词" });
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    await waitFor(() => expect(audio.length).toBeGreaterThan(0));
    const playing = audio.at(-1)!;
    const container = focused.closest("p")!.parentElement!;
    const scrollTo = vi.spyOn(container, "scrollTo").mockImplementation(() => undefined);
    const tick = () => {
      playing.currentTime = 9;
      fireEvent.timeUpdate(playing);
    };

    focused.focus();
    fireEvent.click(focused, { detail: 1 });
    tick();
    expect(stage().getByRole("button", { name: "原有歌词第 2 句" })).toHaveAttribute("aria-current", "true");
    expect(scrollTo).toHaveBeenCalled();

    fireEvent.click(focused, { detail: 1 });
    scrollTo.mockClear();
    // Dispatch the refresh without moving focus so the mounted-row seam is observable.
    fireEvent.click(reload());
    const revised = await stage().findByRole("button", { name: "更新后的歌词" });
    expect(revised).toBe(focused);
    expect(revised).toHaveFocus();
    expect(scrollTo).not.toHaveBeenCalled();

    tick();
    expect(stage().getByRole("button", { name: "更新后的歌词第 2 句" })).toHaveAttribute("aria-current", "true");
    expect(revised).toHaveFocus();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("keeps the same highlighted text during an unrelated scan update, but reads a new lyric location", async () => {
    const nextCatalog = deferred();
    const revisedLyrics = deferred();
    const newest = { ...first, folder: "另一目录", title: "已移动的同一首" };
    const extra = track("file:added-by-scan", { title: "扫描新增的合成歌曲" });
    let finished = false;
    let catalogReads = 0;
    let lyricReads = 0;
    server.use(...musicHandlers({ tracks: [first] }));
    server.use(
      http.post("/api/v1/music/library/scan", ({ response }) =>
        response(202).json(musicStatus(2, { version: 2, scan: { state: "scanning", done: 1, total: 2 } })),
      ),
      http.get("/api/v1/music/library", ({ response }) =>
        response(200).json(
          finished
            ? musicStatus(2, { version: 3 })
            : musicStatus(2, { version: 2, scan: { state: "scanning", done: 1, total: 2 } }),
        ),
      ),
      http.get("/api/v1/music/tracks", async ({ response }) => {
        catalogReads += 1;
        if (catalogReads === 1) return response(200).json({ version: 1, items: [first] });
        if (catalogReads === 2) {
          await nextCatalog.promise;
          return response(200).json({ version: 2, items: [{ ...first, durationMs: 181_000 }, extra] });
        }
        return response(200).json({ version: 3, items: [newest, extra] });
      }),
      http.get(lyricsPath, async () => {
        if (++lyricReads === 1) return lines("原有歌词");
        await revisedLyrics.promise;
        return lines("目录变更后的歌词");
      }),
    );

    renderWindow([first]);
    try {
      await openStage();
      const initial = await stage().findByRole("button", { name: "原有歌词" });
      fireEvent.click(initial);
      expect(initial).toHaveAttribute("aria-current", "true");

      nextCatalog.resolve();
      await screen.findByText(extra.title);
      expect(stage().getByRole("button", { name: "原有歌词" })).toBe(initial);
      expect(initial).toHaveAttribute("aria-current", "true");
      expect(stage().queryByText("正在载入歌词…")).not.toBeInTheDocument();
      expect(lyricReads).toBe(1);

      finished = true;
      expect(await stage().findByRole("heading", { name: newest.title })).toBeInTheDocument();
      expect(stage().getByText("正在载入歌词…")).toBeInTheDocument();
      expect(stage().queryByRole("button", { name: "原有歌词" })).not.toBeInTheDocument();
      revisedLyrics.resolve();
      expect(await stage().findByRole("button", { name: "目录变更后的歌词" })).toHaveAttribute("aria-current", "true");
      expect(lyricReads).toBe(2);
    } finally {
      nextCatalog.resolve();
      revisedLyrics.resolve();
    }
  });

  it.each([false, true])("reads again on immediate settled close and reopen (StrictMode=%s)", async (strict) => {
    let dispatched = 0;
    const second = deferred();
    server.use(
      ...musicHandlers({ tracks: [first] }),
      http.get(lyricsPath, async ({ request }) => {
        if (request.signal.aborted) return Response.error();
        if (++dispatched === 1) return lines("第一次的歌词");
        await second.promise;
        return lines("再次打开的新歌词");
      }),
    );

    renderWindow([first], strict);
    try {
      await openStage();
      await stage().findByRole("button", { name: "第一次的歌词" });
      expect(dispatched).toBe(1);

      close();
      open();

      expect(stage().getByText("正在载入歌词…")).toBeInTheDocument();
      expect(stage().queryByRole("button", { name: "第一次的歌词" })).not.toBeInTheDocument();
      await waitFor(() => expect(dispatched).toBe(2));
      second.resolve();
      expect(await stage().findByRole("button", { name: "再次打开的新歌词" })).toBeInTheDocument();
      expect(dispatched).toBe(2);
    } finally {
      second.resolve();
    }
  });

  it("aborts all six obsolete song reads, close aborts the active one, and forced old replies cannot affect the reopen", async () => {
    const songs = [
      first,
      ...Array.from({ length: 6 }, (_, i) =>
        track(`file:next-${i}`, { title: `合成续曲 ${i}`, lyrics: true, durationMs: 180_000 }),
      ),
    ];
    const attempts: Array<{ id: string; signal: AbortSignal; reply: ReturnType<typeof deferred<Response>> }> = [];
    server.use(
      ...musicHandlers({ tracks: songs }),
      http.get(lyricsPath, ({ params, request }) => {
        const reply = deferred<Response>();
        attempts.push({ id: params.trackId, signal: request.signal, reply });
        return reply.promise;
      }),
    );

    renderWindow(songs);
    try {
      await openStage();
      await waitFor(() => expect(attempts).toHaveLength(1));
      for (let i = 1; i <= 6; i += 1) {
        fireEvent.click(screen.getByRole("button", { name: "下一首" }));
        await waitFor(() => expect(attempts).toHaveLength(i + 1));
        expect(attempts[i - 1].signal.aborted).toBe(true);
      }
      expect(attempts[6].signal.aborted).toBe(false);
      close();
      expect(attempts.every(({ signal }) => signal.aborted)).toBe(true);

      open();
      await waitFor(() => expect(attempts).toHaveLength(8));
      expect(attempts[7].id).toBe(songs[6].id);
      await act(async () => {
        for (const attempt of attempts.slice(0, 7)) attempt.reply.resolve(lines("已退役歌词"));
      });
      expect(stage().getByText("正在载入歌词…")).toBeInTheDocument();
      expect(stage().queryByRole("button", { name: "已退役歌词" })).not.toBeInTheDocument();
      attempts[7].reply.resolve(lines("当前歌曲的歌词"));
      expect(await stage().findByRole("button", { name: "当前歌曲的歌词" })).toBeInTheDocument();
    } finally {
      for (const attempt of attempts) attempt.reply.resolve(lines("结束测试"));
    }
  });

  it("only retries GET, keeps confirmed lyrics on a transient reread error, and never resurrects them after missing", async () => {
    const recovered = deferred();
    let lyricReads = 0;
    let scans = 0;
    server.use(...musicHandlers({ tracks: [first] }));
    server.use(
      http.post("/api/v1/music/library/scan", ({ response }) => {
        scans += 1;
        return response(202).json(musicStatus(1));
      }),
      http.get(lyricsPath, async () => {
        switch (++lyricReads) {
          case 2:
            await recovered.promise;
            return lines("恢复的歌词");
          case 4:
            return readError(404);
          default:
            return readError(503);
        }
      }),
    );

    renderWindow([first]);
    try {
      await openStage();
      await stage().findByText("歌词暂时无法读取");
      const playCalls = started.length;

      const button = reload();
      act(() => {
        fireEvent.click(button);
        fireEvent.click(button);
      });
      await waitFor(() => expect(lyricReads).toBe(2));
      expect(reload()).toBeDisabled();
      recovered.resolve();
      const lyric = await stage().findByRole("button", { name: "恢复的歌词" });

      fireEvent.click(reload());
      await stage().findByText("歌词未能更新，显示的是上次读取的内容。");
      expect(stage().getByRole("button", { name: "恢复的歌词" })).toBe(lyric);

      fireEvent.click(reload());
      await stage().findByText("暂无歌词");
      expect(stage().queryByRole("button", { name: "恢复的歌词" })).not.toBeInTheDocument();
      fireEvent.click(reload());
      await stage().findByText("歌词暂时无法读取");
      expect(stage().queryByRole("button", { name: "恢复的歌词" })).not.toBeInTheDocument();
      expect(lyricReads).toBe(5);
      expect(scans).toBe(1);
      expect(started).toHaveLength(playCalls);
    } finally {
      recovered.resolve();
    }
  });
});

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { musicHandlers, musicStatus } from "../test/handlers/music";
import { http, server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import styles from "./music.module.css";
import { library, rowOf, setupMusicPanel } from "./testMusicPanel";
import { track } from "./testTracks";

const { played } = setupMusicPanel();

describe("MusicPanel", () => {
  it("keeps the song picked after one failed to play", async () => {
    server.use(...musicHandlers({ tracks: library }));
    const audio: HTMLMediaElement[] = [];
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      audio.push(this);
      return Promise.resolve();
    });
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("以父之名");
    const titles = screen
      .getAllByRole("row")
      .map((row) => library.find((item) => within(row).queryByText(item.title))?.title)
      .filter((title) => title !== undefined);
    fireEvent.doubleClick(rowOf(titles[0]));
    await waitFor(() => expect(audio).toHaveLength(1));
    const bar = within(screen.getByRole("contentinfo", { name: "播放控制" }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Left alone, the failed song gives way to the next one.
      fireEvent(audio[0], new Event("error"));
      act(() => vi.advanceTimersByTime(1200));
      expect(bar.getByText(titles[1])).toBeTruthy();
      // A song picked in the meantime stays.
      fireEvent(audio[0], new Event("error"));
      fireEvent.doubleClick(rowOf(titles[0]));
      act(() => vi.advanceTimersByTime(1200));
      expect(bar.getByText(titles[0])).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says the lyrics are loading until they arrive", async () => {
    let deliver: () => void = () => undefined;
    const lyrics = new Promise<void>((resolve) => {
      deliver = resolve;
    });
    server.use(
      ...musicHandlers({ tracks: [track("file:l1", { title: "有歌词的歌", lyrics: true, durationMs: 200_000 })] }),
      http.get("/api/v1/music/tracks/{trackId}/lyrics", async ({ response }) => {
        await lyrics;
        return response(200).json({ text: "[00:01.00]第一句\n[00:05.00]第二句" });
      }),
    );
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("有歌词的歌");
    fireEvent.doubleClick(rowOf("有歌词的歌"));
    fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
    const stage = await screen.findByRole("region", { name: "正在播放" });
    expect(within(stage).getByText("正在载入歌词…")).toBeTruthy();
    expect(within(stage).queryByText("暂无歌词")).toBeNull();
    deliver();
    const first = await within(stage).findByRole("button", { name: "第一句" });
    const second = within(stage).getByRole("button", { name: "第二句" });
    first.closest("p")!.parentElement!.scrollTo = vi.fn();
    fireEvent.click(second);
    expect(second.closest("p")).toHaveClass(styles.active);
    fireEvent.click(first);
    expect(first.closest("p")).toHaveClass(styles.active);
    expect(second.closest("p")).not.toHaveClass(styles.active);
  });

  it.each([0, 500])("holds focused lyrics through keyboard seeks with offset %i", async (offset) => {
    const audio: HTMLMediaElement[] = [];
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      audio.push(this);
      return Promise.resolve();
    });
    server.use(
      ...musicHandlers({ tracks: [track("file:l1", { title: "有歌词的歌", lyrics: true, durationMs: 200_000 })] }),
      http.get("/api/v1/music/tracks/{trackId}/lyrics", ({ response }) =>
        response(200).json({ text: `[offset:${-offset}]\n[00:01.00]第一句\n[00:05.00]第二句\n[00:10.00]第三句` }),
      ),
    );
    const user = userEvent.setup();
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("有歌词的歌");
    fireEvent.doubleClick(rowOf("有歌词的歌"));
    fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
    const stage = await screen.findByRole("region", { name: "正在播放" });
    const first = await within(stage).findByRole("button", { name: "第一句" });
    const second = within(stage).getByRole("button", { name: "第二句" });
    const third = within(stage).getByRole("button", { name: "第三句" });
    const scrollTo = vi.fn();
    const lyricsList = first.closest("p")!.parentElement!;
    lyricsList.scrollTo = scrollTo;
    await waitFor(() => expect(audio.length).toBeGreaterThan(0));
    const playing = audio.at(-1)!;
    const tick = (time: number) => {
      playing.currentTime = time + offset / 1000;
      fireEvent.timeUpdate(playing);
    };

    first.focus();
    tick(6);
    expect(second.closest("p")).toHaveClass(styles.active);
    expect(first).toHaveFocus();
    expect(scrollTo).not.toHaveBeenCalled();

    await user.keyboard("{Enter}");
    expect(playing.currentTime).toBeCloseTo(1 + offset / 1000);
    expect(first.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).not.toHaveBeenCalled();

    // The currently focused lyric is already active; re-seeking it must not
    // resume automatic scrolling for a later, naturally advancing cue.
    await user.keyboard("{Enter}");
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-current", "true");
    expect(scrollTo).not.toHaveBeenCalled();

    tick(6);
    expect(second.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).not.toHaveBeenCalled();

    await user.click(first);
    expect(first.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    tick(6);
    expect(second.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).toHaveBeenCalledTimes(2);

    await user.keyboard("{Enter}");
    expect(first.closest("p")).toHaveClass(styles.active);
    tick(6);
    expect(second.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).toHaveBeenCalledTimes(2);

    first.blur();
    tick(11);
    expect(third.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).toHaveBeenCalledTimes(3);

    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    fireEvent.wheel(lyricsList);
    tick(1);
    expect(first.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).toHaveBeenCalledTimes(3);

    clock.mockReturnValue(now + 4000);
    tick(6);
    expect(scrollTo).toHaveBeenCalledTimes(4);
    fireEvent.touchMove(lyricsList);
    tick(11);
    expect(third.closest("p")).toHaveClass(styles.active);
    expect(scrollTo).toHaveBeenCalledTimes(4);

    clock.mockReturnValue(now + 8000);
    tick(1);
    expect(scrollTo).toHaveBeenCalledTimes(5);
    clock.mockRestore();
  });

  it("lets new lyrics follow playback after a focused lyric retires on track change", async () => {
    const audio: HTMLMediaElement[] = [];
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      audio.push(this);
      return Promise.resolve();
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      ...musicHandlers({
        tracks: [
          track("file:l1", { title: "A 歌曲", lyrics: true, durationMs: 200_000 }),
          track("file:l2", { title: "B 歌曲", lyrics: true, durationMs: 200_000 }),
        ],
      }),
      http.post("/api/v1/music/plays", ({ response }) => response(204).empty()),
      http.get("/api/v1/music/tracks/{trackId}/lyrics", async ({ request, response }) => {
        const second = decodeURIComponent(new URL(request.url).pathname).includes("/file:l2/");
        if (second) await held;
        return response(200).json({
          text: second ? "[00:01.00]乙首行\n[00:05.00]乙次行" : "[00:01.00]甲首行\n[00:05.00]甲次行",
        });
      }),
    );
    try {
      render(<MusicPanel userId="user:u1" />);
      await screen.findByText("A 歌曲");
      fireEvent.doubleClick(rowOf("A 歌曲"));
      fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
      const stage = await screen.findByRole("region", { name: "正在播放" });
      const old = await within(stage).findByRole("button", { name: "甲首行" });
      await waitFor(() => expect(audio.length).toBeGreaterThan(0));
      old.focus();
      expect(old).toHaveFocus();

      expect(audio.at(-1)).toHaveAttribute("src", "/api/v1/music/tracks/file%3Al1/stream");
      const playCount = audio.length;
      fireEvent.ended(audio.at(-1)!);
      expect(await within(stage).findByText("正在载入歌词…")).toBeInTheDocument();
      expect(old).not.toBeInTheDocument();
      expect(old).not.toHaveFocus();

      release();
      const next = await within(stage).findByRole("button", { name: "乙次行" });
      const scrollTo = vi.fn();
      next.closest("p")!.parentElement!.scrollTo = scrollTo;
      await waitFor(() => expect(audio.length).toBeGreaterThan(playCount));
      const playing = audio.at(-1)!;
      expect(playing).toHaveAttribute("src", "/api/v1/music/tracks/file%3Al2/stream");
      playing.currentTime = 6;
      fireEvent.timeUpdate(playing);
      expect(next.closest("p")).toHaveClass(styles.active);
      expect(scrollTo).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  async function openNowPlaying(openerName: string) {
    server.use(
      ...musicHandlers({ tracks: [track("file:focus", { title: "焦点测试歌曲", lyrics: true })] }),
      http.get("/api/v1/music/tracks/{trackId}/lyrics", ({ response }) =>
        response(200).json({ text: "[00:01.00]合成歌词" }),
      ),
    );
    const user = userEvent.setup();
    const { rerender } = render(
      <>
        <MusicPanel userId="user:u1" />
        <button type="button">另一个应用</button>
      </>,
    );
    await screen.findByText("焦点测试歌曲");
    fireEvent.doubleClick(rowOf("焦点测试歌曲"));
    const opener = screen.getByRole("button", { name: openerName });
    opener.focus();
    await user.keyboard("{Enter}");
    const stage = await screen.findByRole("region", { name: "正在播放" });
    const close = within(stage).getByRole("button", { name: "收起正在播放" });
    return { user, opener, stage, close, rerender };
  }

  it("leaves lyrics open on an unconsumed Escape in a sibling application", async () => {
    const { user, stage } = await openNowPlaying("歌词");
    const lyric = await within(stage).findByRole("button", { name: "合成歌词" });
    lyric.focus();
    expect(lyric).toHaveFocus();
    const sibling = screen.getByRole("button", { name: "另一个应用" });
    const seen = vi.fn();
    sibling.addEventListener("keydown", seen);
    sibling.focus();
    expect(sibling).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(seen).toHaveBeenCalledOnce();
    expect(sibling).toHaveFocus();
    expect(stage).toBeInTheDocument();
  });

  it.each(["打开正在播放", "歌词"])("accepts immediate Escape from the still-focused %s opener", async (name) => {
    const { user, stage, opener } = await openNowPlaying(name);
    expect(opener).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(stage).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it.each([
    { openerName: "打开正在播放", key: "{Escape}" },
    { openerName: "歌词", key: "{Enter}" },
  ])("restores focus to the exact $openerName opener on $key dismissal", async ({ openerName, key }) => {
    const { user, opener, stage, close } = await openNowPlaying(openerName);
    const focused = key === "{Escape}" ? await within(stage).findByRole("button", { name: "合成歌词" }) : close;
    focused.focus();
    expect(focused).toHaveFocus();
    await user.keyboard(key);
    expect(stage).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("leaves Now Playing open when an inner control consumes Escape", async () => {
    const { user, opener, stage, close } = await openNowPlaying("歌词");
    close.addEventListener("keydown", (event) => event.preventDefault(), { once: true });
    close.focus();
    await user.keyboard("{Escape}");
    expect(stage).toBeInTheDocument();
    expect(close).toHaveFocus();
    expect(opener).not.toHaveFocus();
  });

  it("does not steal focus from the queue opener when leaving Now Playing", async () => {
    const { user, opener, stage } = await openNowPlaying("打开正在播放");
    const queue = screen.getByRole("button", { name: "播放队列" });
    queue.focus();
    await user.keyboard("{Enter}");
    expect(stage).not.toBeInTheDocument();
    expect(queue).toHaveFocus();
    expect(opener).not.toHaveFocus();
  });

  it("retires the old stage across an account change and return", async () => {
    const { opener, stage, close, rerender } = await openNowPlaying("歌词");
    close.focus();
    rerender(<MusicPanel userId="user:u2" />);
    expect(stage).not.toBeInTheDocument();
    expect(opener).not.toHaveFocus();
    rerender(<MusicPanel userId="user:u1" />);
    expect(screen.queryByRole("region", { name: "正在播放" })).not.toBeInTheDocument();
  });

  it("keeps the stage closed after the playing track disappears and a later track starts", async () => {
    const { user, opener, stage } = await openNowPlaying("歌词");
    const later = track("file:later", { title: "后来播放的歌曲" });
    server.use(
      http.post("/api/v1/music/library/scan", ({ response }) => response(202).json(musicStatus(1, { version: 2 }))),
      http.get("/api/v1/music/tracks", ({ response }) => response(200).json({ version: 2, items: [later] })),
    );
    await user.click(screen.getByRole("button", { name: "重新扫描音乐库" }));
    await screen.findByText(later.title);
    expect(stage).not.toBeInTheDocument();
    expect(opener).toBeDisabled();
    fireEvent.doubleClick(rowOf(later.title));
    expect(opener).toBeEnabled();
    expect(screen.queryByRole("region", { name: "正在播放" })).not.toBeInTheDocument();
    expect(opener).not.toHaveFocus();
  });

  it.each([
    ["-2400", "7.400"],
    ["+2400", "2.600"],
    ["+8000", null],
    ["-195000", "inert"],
    ["-210000", "inert"],
    ["+2400bad", "5.000"],
    ["0", "5.000"],
    ["bad", "5.000"],
    ["", "5.000"],
  ])("seeks to the LRC offset-adjusted timestamp (%s)", async (offset, start) => {
    const previousScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: vi.fn(), configurable: true, writable: true });
    onTestFinished(() => {
      if (previousScrollTo) Object.defineProperty(HTMLElement.prototype, "scrollTo", previousScrollTo);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
    });
    server.use(
      ...musicHandlers({
        tracks: [track("file:lrc", { title: "有偏移歌词", lyrics: true, transcode: true, durationMs: 200_000 })],
      }),
      http.get("/api/v1/music/tracks/{trackId}/lyrics", ({ response }) =>
        response(200).json({ text: `${offset ? `[offset:${offset}]\n` : ""}[00:05.00]第一句\n[00:12.00]第二句` }),
      ),
    );
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("有偏移歌词");
    fireEvent.doubleClick(rowOf("有偏移歌词"));
    await waitFor(() => expect(played.at(-1)).toMatch(/file%3Alrc\/stream$/));
    fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
    if (start === "inert") {
      const line = await screen.findByText("第一句");
      expect(line.closest("p")).not.toHaveClass(styles.active);
      expect(screen.queryByRole("button", { name: "第一句" })).toBeNull();
      const count = played.length;
      fireEvent.click(line);
      expect(played).toHaveLength(count);
      return;
    }
    const first = await screen.findByRole("button", { name: "第一句" });
    first.closest("p")!.parentElement!.scrollTo = vi.fn();
    fireEvent.click(first);
    expect(new URL(played.at(-1)!, "http://localhost").searchParams.get("start")).toBe(start);
  });

  it("waits for direct audio duration before shifted lyric seeking", async () => {
    server.use(
      ...musicHandlers({ tracks: [track("file:length", { title: "未知时长", lyrics: true, durationMs: 0 })] }),
      http.get("/api/v1/music/tracks/{trackId}/lyrics", ({ response }) =>
        response(200).json({ text: "[offset:-2400]\n[00:05.00]第一句" }),
      ),
    );
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("未知时长");
    fireEvent.doubleClick(rowOf("未知时长"));
    fireEvent.click(await screen.findByRole("button", { name: "歌词" }));
    await screen.findByText("第一句");
    expect(screen.queryByRole("button", { name: "第一句" })).toBeNull();
    const audio = vi.mocked(HTMLMediaElement.prototype.play).mock.contexts.at(-1) as HTMLMediaElement;
    expect(audio).toBeDefined();
    vi.spyOn(audio, "duration", "get").mockReturnValue(200);
    fireEvent(audio, new Event("durationchange"));
    const line = await screen.findByRole("button", { name: "第一句" });
    line.closest("p")!.parentElement!.scrollTo = vi.fn();
    fireEvent.click(line);
    expect(audio.currentTime).toBeCloseTo(7.4);
  });

  it("restarts a decoded track's stream from where the listener seeks", async () => {
    server.use(
      ...musicHandlers({
        tracks: [
          ...library,
          track("file:ape", { title: "无损的歌", format: "ape", transcode: true, durationMs: 300_000 }),
        ],
      }),
    );
    // A playing element: seeking keeps it playing from the new start.
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    render(<MusicPanel userId="user:u1" />);
    await screen.findByText("无损的歌");
    expect(within(rowOf("无损的歌")).getByText("APE")).toBeTruthy();
    fireEvent.doubleClick(rowOf("无损的歌"));
    await waitFor(() => expect(played.at(-1)).toMatch(/file%3Aape\/stream$/));
    const progress = screen.getByRole("slider", { name: "播放进度" });
    expect(progress.getAttribute("aria-valuemax")).toBe("300");
    fireEvent.keyDown(progress, { key: "PageUp" });
    await waitFor(() => expect(played.at(-1)).toMatch(/file%3Aape\/stream\?start=20\.000$/));
    expect(progress.getAttribute("aria-valuenow")).toBe("20");
  });
});

it("does not report that playback skipped a sole failed song", async () => {
  const [song] = library;
  server.use(...musicHandlers({ tracks: [song] }));
  const audio: HTMLMediaElement[] = [];
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    audio.push(this);
    return Promise.resolve();
  });
  render(<MusicPanel userId="user:u1" />);
  await screen.findByText(song.title);
  fireEvent.doubleClick(rowOf(song.title));
  await waitFor(() => expect(audio).toHaveLength(1));
  fireEvent(audio[0], new Event("error"));
  expect(await screen.findByText(`无法播放“${song.title}”`, { exact: false })).toHaveTextContent(
    `无法播放“${song.title}”`,
  );
  expect(screen.queryByText(/已跳过/)).not.toBeInTheDocument();
  expect(within(screen.getByRole("contentinfo", { name: "播放控制" })).getByText(song.title)).toBeInTheDocument();
});

it("explains a browser-blocked play when no media error comes and permits explicit retry", async () => {
  const [song] = library;
  server.use(...musicHandlers({ tracks: [song] }));
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockRejectedValueOnce(new DOMException("play refused", "NotAllowedError"))
    .mockResolvedValue(undefined);
  render(<MusicPanel userId="user:u1" />);
  await screen.findByText(song.title);
  fireEvent.doubleClick(rowOf(song.title));
  expect(await screen.findByText("浏览器阻止了播放，请再次点按播放")).toBeInTheDocument();
  const controls = within(screen.getByRole("contentinfo", { name: "播放控制" }));
  expect(controls.getByText(song.title)).toBeInTheDocument();
  expect(play).toHaveBeenCalledTimes(1);
  fireEvent.click(controls.getByRole("button", { name: "播放" }));
  await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
});

it("ignores a late browser refusal after choosing another song", async () => {
  let rejectOld: (error: unknown) => void = () => {};
  const old = new Promise<void>((_resolve, reject) => {
    rejectOld = reject;
  });
  server.use(...musicHandlers({ tracks: library }));
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockReturnValueOnce(old).mockResolvedValue(undefined);
  render(<MusicPanel userId="user:u1" />);
  await screen.findByText(library[0].title);
  fireEvent.doubleClick(rowOf(library[0].title));
  await waitFor(() => expect(play).toHaveBeenCalledTimes(1));
  fireEvent.doubleClick(rowOf(library[1].title));
  await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
  await act(async () => rejectOld(new DOMException("late refusal", "NotAllowedError")));
  expect(screen.queryByText("浏览器阻止了播放，请再次点按播放")).not.toBeInTheDocument();
  expect(within(screen.getByRole("contentinfo", { name: "播放控制" })).getByText(library[1].title)).toBeInTheDocument();
});

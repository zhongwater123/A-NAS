import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../../../test/resizeObserver";
import { http, server } from "../../../test/server";
import type { Timeline } from "../../api/client";
import { CutProvider, createCutStore, select } from "../../app/cutStore";
import { FilmPlayer, PictureWait, SLOWEST } from "../../app/player";
import { keys } from "../../app/works";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages } from "../../ui/messages";
import { ToastProvider } from "../../ui/Toast";
import { VideoCutPanel } from "../../VideoCutPanel";
import layout from "../layout.module.css";
import { ShotTrack } from "./ShotTrack";
import tracks from "./tracks.module.css";

// The player (M6-1), the shot track (M6-2) and the parts' names, on
// the stand-ins. jsdom plays nothing: the song's time is set by hand and
// told with timeupdate, as a browser tells it, and a video is loaded or
// fails when a test says so. The film here: 前奏 slots 1–2 (0–4 s), 主歌
// 3–7 (4–14 s), 副歌 8–13 (14–26 s), 尾奏 14–15 (26–30 s), two seconds each.
let fake: VenusFake;
let workId: string;

// What a browser would keep for each element: playing or not, and how much it has loaded.
const playing = new WeakSet<HTMLMediaElement>();
const loaded = new WeakMap<HTMLMediaElement, number>();

beforeEach(() => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
  workId = fake.made("k", [
    { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
  ]).id;
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    playing.add(this);
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    playing.delete(this);
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(function (this: HTMLMediaElement) {
    return !playing.has(this);
  });
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockImplementation(function (this: HTMLMediaElement) {
    return loaded.get(this) ?? 0;
  });
});

afterEach(() => vi.restoreAllMocks());

function found<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`no ${what}`);
  return value;
}

const song = () => found(document.querySelector("audio"), "song");
const pictures = () => Array.from(document.querySelectorAll("video"));
const front = () => found(document.querySelector<HTMLVideoElement>('video[data-front="true"]'), "picture in front");
const back = () => found(document.querySelector<HTMLVideoElement>('video[data-next="true"]'), "picture behind");
const card = (slot: number) => screen.getByRole("button", { name: messages.shot(slot) });
const playhead = () => screen.getByRole("status", { name: messages.playhead });
const shotTrack = () => screen.getByRole("region", { name: messages.shotTrack });

// songAt moves the song to t seconds and tells the page, as a playing song does.
function songAt(t: number) {
  act(() => {
    song().currentTime = t;
    song().dispatchEvent(new Event("timeupdate"));
  });
}

// watchTimes records what is written to an element's currentTime from now
// on (a seek), and still writes it.
function watchTimes() {
  const set = vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set");
  return (element: HTMLMediaElement) =>
    set.mock.calls.filter((_, i) => set.mock.contexts[i] === element).map(([t]) => t);
}

// load says a picture has a frame to show, or could not be loaded.
function load(video: HTMLVideoElement, ok = true) {
  act(() => {
    if (ok) loaded.set(video, HTMLMediaElement.HAVE_ENOUGH_DATA);
    video.dispatchEvent(new Event(ok ? "loadeddata" : "error"));
  });
}

function previewPool(parts: number[], overrides: Partial<Timeline["shots"][number]>[] = []) {
  const store = createCutStore();
  const player = new FilmPlayer(store);
  const videos = Array.from({ length: 6 }, () => document.createElement("video"));
  const audio = document.createElement("audio");
  const close = player.attach(audio, ...videos);
  const timeline = fake.timeline(workId);
  const shots = parts.map((part, i) => ({
    ...timeline.shots[i],
    part,
    assetId: `asset-${i}`,
    start: i,
    end: i + 1,
    ...overrides[i],
  }));
  const assets = shots.map(({ assetId }) => ({ ...fake.assetsOf(workId)[0], assetId, proxy: "ready" as const }));
  player.setProxies(assets);
  player.setFilm({ workId, shots, duration: parts.length, songFrom: 0 });
  return { player, videos, audio, store, assets, close };
}

// openFilm opens the film page; wait is how long a shot may show no frame
// before it says it failed (10 seconds on the page, by default far longer
// than a test here). The page polls every 30 ms. inWindow puts it in a
// desktop window's frame, which can be minimized (its keys then need the
// window focused).
async function openFilm(wait = 60_000, inWindow = false) {
  const page = (
    <PictureWait.Provider value={wait}>
      <VideoCutPanel poll={30} />
    </PictureWait.Provider>
  );
  render(inWindow ? <div data-window-id="videocut">{page}</div> : page);
  await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
  await screen.findByRole("button", { name: messages.shot(1) });
  // The film is the player's once the song's place in it is read.
  await waitFor(() => expect(song().getAttribute("src")).toMatch(/\/song\/audio$/));
}

const showPart = (label: string) =>
  userEvent.click(within(screen.getByRole("region", { name: "段落" })).getByRole("button", { name: label }));

describe("the player (M6-1)", () => {
  it("shows the transport row, plays and pauses with its button and the space bar, and stops on the last frame", async () => {
    await openFilm();
    const player = screen.getByRole("region", { name: messages.player });
    // No 预览 tag; the aspect is plain text (PRD v0.2), the length shows at every width.
    expect(within(player).queryByText("预览")).toBeNull();
    const aspect = within(player).getByText("16:9");
    expect(getComputedStyle(aspect).borderTopStyle).not.toBe("solid");
    expect(within(player).getByRole("button", { name: messages.fullScreen })).toBeInTheDocument();
    expect(within(player).getByRole("button", { name: messages.play })).toHaveAttribute("title", messages.play);
    expect(playhead()).toHaveTextContent(/^0:00\.0$/);
    const length = within(player).getByText(/\/ 0:30/);
    expect(length.closest(`.${layout.wideOnly}`)).toBeNull();
    expect(within(player).getByText(messages.playingShot("前奏", 1))).toBeInTheDocument();
    // Two pictures: the first shot in front, the next one waiting behind at
    // its in point, asked for as a prefetch if it was laid before the video
    // list said its proxy is made.
    const [first, second] = pictures();
    expect(front()).toBe(first);
    for (const picture of [first, second]) expect(picture.preload).toBe("auto");
    expect(first.getAttribute("src")).toMatch(/\/proxy$/);
    expect(second.getAttribute("src")).toMatch(/\/proxy(\?prefetch=1)?$/);

    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    expect(playing.has(song())).toBe(true);
    songAt(4.4);
    expect(playhead()).toHaveTextContent(/^0:04\.4$/);
    expect(within(player).getByText(messages.playingShot("主歌", 3))).toBeInTheDocument();

    // The space bar, with focus on the play button: it pauses and plays, and
    // does not click the button again.
    await userEvent.keyboard(" ");
    expect(within(player).getByRole("button", { name: messages.play })).toBeInTheDocument();
    expect(playing.has(song())).toBe(false);
    await userEvent.keyboard(" ");
    expect(within(player).getByRole("button", { name: messages.pause })).toBeInTheDocument();
    // With focus on a shot card it pauses and plays too, and does not click
    // the card: the selection stays (the product manager's decision of 12-04).
    await userEvent.click(card(3));
    expect(card(3)).toHaveFocus();
    expect(card(3)).toHaveAttribute("aria-pressed", "true");
    await userEvent.keyboard(" ");
    expect(card(3)).toHaveAttribute("aria-pressed", "true");
    expect(within(player).getByRole("button", { name: messages.play })).toBeInTheDocument();
    expect(playing.has(song())).toBe(false);
    await userEvent.keyboard(" ");
    expect(card(3)).toHaveAttribute("aria-pressed", "true");
    expect(within(player).getByRole("button", { name: messages.pause })).toBeInTheDocument();
    expect(playing.has(song())).toBe(true);

    // At the end it stops, on the last shot's last frame.
    songAt(30);
    expect(within(player).getByRole("button", { name: messages.play })).toBeInTheDocument();
    expect(playhead()).toHaveTextContent(/^0:30\.0$/);
    expect(front().currentTime).toBe(2);
    expect(playing.has(front())).toBe(false);
    // Played again, it starts from the beginning (the product manager's decision of 12-04).
    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    expect(song().currentTime).toBe(0);
    expect(playhead()).toHaveTextContent(/^0:00\.0$/);
    expect(within(player).getByRole("button", { name: messages.pause })).toBeInTheDocument();
    expect(playing.has(song())).toBe(true);
    expect(within(player).getByText(messages.playingShot("前奏", 1))).toBeInTheDocument();
  });

  it("leaves the space bar to a control whose own key it is, as the inspector's tabs (#846 review)", async () => {
    await openFilm();
    const player = screen.getByRole("region", { name: messages.player });
    await userEvent.click(card(1));
    const assistant = screen.getByRole("tab", { name: messages.assistant });
    expect(assistant).toHaveAttribute("aria-selected", "false");
    act(() => assistant.focus());
    await userEvent.keyboard(" ");
    // The tab takes it: 助手 is shown, and the film does not play.
    expect(assistant).toHaveAttribute("aria-selected", "true");
    expect(playing.has(song())).toBe(false);
    expect(within(player).getByRole("button", { name: messages.play })).toBeInTheDocument();
  });

  it("frames a 9:16 film in 16:9, and puts the picture alone in full screen", async () => {
    // A made film's settings cannot be changed: set as if chosen on the prepare page.
    fake.project(workId).settings.aspect = "9:16";
    // jsdom has no full screen: the page's request is taken here.
    const request = vi.fn(() => Promise.resolve());
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { value: request, configurable: true });
    try {
      await openFilm();
      const player = screen.getByRole("region", { name: messages.player });
      expect(within(player).getByText("9:16")).toBeInTheDocument();
      // The frame is the stylesheet's 16:9, not the work's aspect.
      const frame = found(front().parentElement, "frame");
      expect(frame.getAttribute("style")).toBeNull();

      await userEvent.click(within(player).getByRole("button", { name: messages.fullScreen }));
      expect(request).toHaveBeenCalledTimes(1);
      const target = request.mock.contexts[0] as unknown as HTMLElement;
      expect(target).toBe(frame);
      expect(within(target).queryByRole("button")).toBeNull();
    } finally {
      delete (HTMLElement.prototype as { requestFullscreen?: unknown }).requestFullscreen;
    }
  });

  it("puts the picture in full screen from a window already filling the screen (全屏, 用户 12-11)", async () => {
    const request = vi.fn(() => Promise.resolve());
    const exit = vi.fn(() => Promise.resolve());
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { value: request, configurable: true });
    Object.defineProperty(document, "exitFullscreen", { value: exit, configurable: true });
    // The window's content fills the screen, from its title bar's 全屏.
    Object.defineProperty(document, "fullscreenElement", { value: document.body, configurable: true });
    try {
      await openFilm();
      const player = screen.getByRole("region", { name: messages.player });
      const button = within(player).getByRole("button", { name: messages.fullScreen });
      expect(button).toHaveAttribute("aria-pressed", "false");
      await userEvent.click(button);
      // Into the picture's own full screen, not out of the window's.
      expect(request).toHaveBeenCalledTimes(1);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      delete (HTMLElement.prototype as { requestFullscreen?: unknown }).requestFullscreen;
      delete (document as { exitFullscreen?: unknown }).exitFullscreen;
      delete (document as { fullscreenElement?: unknown }).fullscreenElement;
    }
  });

  it("puts a shot it was not waiting with where the song is, as when a short shot is passed", async () => {
    await openFilm();
    await userEvent.click(screen.getByRole("button", { name: messages.play }));
    songAt(0.5);
    // A timeupdate a second late passes slot 2: slot 3 (4–6 s) was not waiting behind.
    const third = fake.timeline(workId).shots[2];
    const seeks = watchTimes();
    songAt(4.5);
    expect(screen.getByText(messages.playingShot("主歌", 3))).toBeInTheDocument();
    expect(front().currentTime).toBe(third.from + 0.5);
    expect(seeks(front()).at(-1)).toBe(third.from + 0.5);
  });

  it("while the film exports, plays but takes no drag on the timeline", async () => {
    await openFilm();
    act(() => {
      fake.options.advanceOnRead = false;
      fake.export(workId, "e");
    });
    expect(await screen.findByRole("progressbar", { name: messages.exportProgress })).toBeInTheDocument();
    expect(getComputedStyle(shotTrack()).pointerEvents).toBe("none");
    // Even a press that reaches the band moves nothing.
    const band = found(card(2).parentElement?.querySelector("[data-drag]"), "band");
    fireEvent.pointerDown(band, { clientX: 150, pointerId: 1 });
    expect(playhead()).toHaveTextContent(/^0:00\.0$/);
    await userEvent.click(screen.getByRole("button", { name: messages.play }));
    expect(playing.has(song())).toBe(true);
  });

  it("shows grey and 加载中 for a shot whose video cannot be loaded, while the song and the playhead go on", async () => {
    await openFilm();
    const player = screen.getByRole("region", { name: messages.player });
    expect(within(player).getByText(messages.pictureLoading)).toBeInTheDocument();
    load(front());
    expect(within(player).queryByText(messages.pictureLoading)).toBeNull();

    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    const first = front();
    songAt(2.1);
    // The second shot was waiting in the other picture: it comes to the front.
    expect(front()).not.toBe(first);
    load(front(), false);
    expect(within(player).getByText(messages.pictureLoading)).toBeInTheDocument();
    songAt(3.5);
    expect(playhead()).toHaveTextContent(/^0:03\.5$/);
    expect(playing.has(song())).toBe(true);
    expect(within(player).getByRole("button", { name: messages.pause })).toBeInTheDocument();
  });

  it("says 音乐播放失败 and pauses when the song cannot be played, or breaks off as it plays", async () => {
    await openFilm();
    const player = screen.getByRole("region", { name: messages.player });
    // The song refused: play pressed, the film stays paused and says why.
    const refuse = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementation(() => Promise.reject(new DOMException("no source", "NotSupportedError")));
    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    expect(await screen.findByText(messages.songFailed)).toBeInTheDocument();
    expect(within(player).getByRole("button", { name: messages.play })).toBeInTheDocument();

    // Playing, then the song breaks off.
    refuse.mockImplementation(function (this: HTMLMediaElement) {
      playing.add(this);
      return Promise.resolve();
    });
    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    expect(playing.has(song())).toBe(true);
    act(() => {
      song().dispatchEvent(new Event("error"));
    });
    expect(within(player).getByRole("button", { name: messages.play })).toBeInTheDocument();
    expect(playing.has(song())).toBe(false);
    await waitFor(() => expect(screen.getAllByText(messages.songFailed)).toHaveLength(2));
  });

  it("follows the song paused or played from outside, and holds the pictures while the song waits for data (#846 review)", async () => {
    await openFilm();
    for (const picture of pictures()) load(picture);
    const player = screen.getByRole("region", { name: messages.player });
    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    expect(playing.has(front())).toBe(true);

    // The song runs out of data: the picture waits for it, the film still plays.
    act(() => {
      song().dispatchEvent(new Event("waiting"));
    });
    expect(playing.has(front())).toBe(false);
    expect(within(player).getByRole("button", { name: messages.pause })).toBeInTheDocument();
    act(() => {
      song().dispatchEvent(new Event("playing"));
    });
    expect(playing.has(front())).toBe(true);

    // A media key pauses the song: the film pauses with it.
    act(() => {
      playing.delete(song());
      song().dispatchEvent(new Event("pause"));
    });
    expect(within(player).getByRole("button", { name: messages.play })).toBeInTheDocument();
    expect(playing.has(front())).toBe(false);
    // And plays it again: the film plays with it.
    act(() => {
      playing.add(song());
      song().dispatchEvent(new Event("play"));
    });
    expect(within(player).getByRole("button", { name: messages.pause })).toBeInTheDocument();
    expect(playing.has(front())).toBe(true);
  });

  it("says nothing when a play is cut short by a pause", async () => {
    await openFilm();
    const player = screen.getByRole("region", { name: messages.player });
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.reject(new DOMException("interrupted", "AbortError")),
    );
    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(messages.songFailed)).toBeNull();
  });

  it("says 音乐播放失败 when the song cannot be loaded, paused too (PRD A.3)", async () => {
    await openFilm();
    const player = screen.getByRole("region", { name: messages.player });
    act(() => {
      song().dispatchEvent(new Event("error"));
    });
    expect(await screen.findByText(messages.songFailed)).toBeInTheDocument();
    expect(within(player).getByRole("button", { name: messages.play })).toBeInTheDocument();
  });

  it("says 这段画面加载失败 after the wait, paused too; 重试 loads this shot alone again; from the third, to contact us", async () => {
    // Long enough that 加载中 is still there when looked for right after
    // opening and right after 重试, on a busy machine too.
    await openFilm(400);
    const player = screen.getByRole("region", { name: messages.player });
    expect(within(player).getByText(messages.pictureLoading)).toBeInTheDocument();
    // Paused, no frame: after the wait it failed (10 seconds on the page).
    expect(await within(player).findByText(messages.pictureFailed)).toBeInTheDocument();
    const behind = back();
    const waiting = behind.getAttribute("src");

    // 重试: this shot's picture from a new address; the one waiting behind is left alone.
    await userEvent.click(within(player).getByRole("button", { name: messages.retry }));
    expect(front().getAttribute("src")).toMatch(/\/proxy\?retry=1$/);
    expect(behind.getAttribute("src")).toBe(waiting);
    expect(within(player).getByText(messages.pictureLoading)).toBeInTheDocument();
    expect(await within(player).findByText(messages.pictureFailed)).toBeInTheDocument();
    expect(screen.queryByText(messages.tooManyRetries)).toBeNull();

    // The third failure of this shot says to contact us.
    await userEvent.click(within(player).getByRole("button", { name: messages.retry }));
    expect(front().getAttribute("src")).toMatch(/\/proxy\?retry=2$/);
    expect(await screen.findByText(messages.tooManyRetries)).toBeInTheDocument();

    // A frame at last: the shot shows, and its failures are cleared.
    await userEvent.click(within(player).getByRole("button", { name: messages.retry }));
    load(front());
    expect(within(player).queryByText(messages.pictureLoading)).toBeNull();
    expect(within(player).queryByText(messages.pictureFailed)).toBeNull();
  });

  it("keeps 重试's address when the shot is laid again: play pressed, the same card clicked", async () => {
    await openFilm(50);
    const player = screen.getByRole("region", { name: messages.player });
    expect(await within(player).findByText(messages.pictureFailed)).toBeInTheDocument();
    await userEvent.click(within(player).getByRole("button", { name: messages.retry }));
    const retried = front();
    expect(retried.getAttribute("src")).toMatch(/\/proxy\?retry=1$/);
    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    expect(front()).toBe(retried);
    expect(retried.getAttribute("src")).toMatch(/\/proxy\?retry=1$/);
    await userEvent.click(card(1));
    expect(retried.getAttribute("src")).toMatch(/\/proxy\?retry=1$/);
  });

  it("takes back a shot's failure once a read fails at the network: it was the network's", async () => {
    await openFilm(50);
    const player = screen.getByRole("region", { name: messages.player });
    expect(await within(player).findByText(messages.pictureFailed)).toBeInTheDocument();
    // The NAS stops answering; the browser still says it is online.
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}", ({ response }) => response.untyped(HttpResponse.error())),
    );
    // In doubt from the first read that fails (after its retry): the failure goes.
    await waitFor(() => expect(within(player).queryByText(messages.pictureFailed)).toBeNull(), { timeout: 4_000 });
    expect(within(player).getByText(messages.pictureLoading)).toBeInTheDocument();
    // Down after the second: the top bar says so, and still no shot fails.
    expect(await screen.findByText(messages.offline, {}, { timeout: 6_000 })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(within(player).queryByText(messages.pictureFailed)).toBeNull();
    expect(screen.queryByText(messages.tooManyRetries)).toBeNull();
  }, 15_000);

  it("plays on past a shot that failed: the next comes at its time", async () => {
    await openFilm(50);
    const player = screen.getByRole("region", { name: messages.player });
    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    expect(await within(player).findByText(messages.pictureFailed)).toBeInTheDocument();
    expect(playing.has(song())).toBe(true);
    songAt(2.1);
    expect(within(player).getByText(messages.playingShot("前奏", 2))).toBeInTheDocument();
    expect(within(player).queryByText(messages.pictureFailed)).toBeNull();
    expect(within(player).getByText(messages.pictureLoading)).toBeInTheDocument();
  });

  it("while the network is down, says no shot failed: the top bar says the network is down", async () => {
    let online = false;
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });
    try {
      await openFilm(50);
      const player = screen.getByRole("region", { name: messages.player });
      expect(screen.getByText(messages.offline)).toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(within(player).queryByText(messages.pictureFailed)).toBeNull();
      expect(within(player).getByText(messages.pictureLoading)).toBeInTheDocument();
      // Back up: the shot is waited for again from now.
      act(() => {
        online = true;
        window.dispatchEvent(new Event("online"));
      });
      expect(screen.queryByText(messages.offline)).toBeNull();
      expect(await within(player).findByText(messages.pictureFailed)).toBeInTheDocument();
    } finally {
      delete (window.navigator as { onLine?: boolean }).onLine;
      // The query client's own idea of the network is the whole test run's.
      window.dispatchEvent(new Event("online"));
    }
  });

  it("turns to the next shot waiting at its in point without a seek, and puts a picture that drifts back", async () => {
    await openFilm();
    for (const picture of pictures()) load(picture);
    await userEvent.click(screen.getByRole("button", { name: messages.play }));
    const next = back();
    const from = fake.timeline(workId).shots[1].from;
    expect(next.currentTime).toBe(from);
    const seeks = watchTimes();

    songAt(2.1);
    expect(front()).toBe(next);
    expect(seeks(next)).toEqual([]);
    expect(playing.has(next)).toBe(true);
    // jsdom's picture does not move on: half a second in, it is more than 0.3 s behind the song.
    songAt(2.5);
    expect(seeks(next)).toEqual([from + 0.5]);
  });

  it("clicks a prepared shot without seeking away its decoded frame (#952 P0-2)", async () => {
    await openFilm();
    const next = back();
    load(next);
    const seeks = watchTimes();
    await userEvent.click(card(2));
    expect(front()).toBe(next);
    expect(seeks(next)).toEqual([]);
  });

  it("keeps both proxy sources on a jump to another moment of the video behind (#952)", async () => {
    const shots = fake.timeline(workId).shots;
    // A, B, B, A: jump from shot 1 to 3. Both needed videos are already here.
    shots[1].assetId = "b";
    shots[2].assetId = "b";
    shots[2].from = 12;
    shots[2].to = 14;
    await openFilm();
    const a = front();
    const b = back();
    load(a);
    load(b);
    const setSource = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
    const seeks = watchTimes();
    await showPart("主歌");
    expect(front()).toBe(b);
    expect(back()).toBe(a);
    expect(seeks(b)).toEqual([12]);
    expect(setSource).not.toHaveBeenCalled();
  });

  it("returns to an idle proxy even after another pair of sources took the active positions (#952)", async () => {
    const shots = fake.timeline(workId).shots;
    shots[1].assetId = "b";
    shots[2].assetId = "c";
    shots[3].assetId = "d";
    vi.spyOn(HTMLMediaElement.prototype, "networkState", "get").mockReturnValue(HTMLMediaElement.NETWORK_IDLE);
    await openFilm();
    const original = front();
    load(original);
    load(back());

    await showPart("主歌");
    // On screen until the shot jumped to has its frame (#952).
    expect(front()).toBe(original);
    load(
      found(
        pictures().find((video) => video.getAttribute("src")?.includes("/assets/c/")),
        "shot 3's picture",
      ),
    );
    expect(front()).not.toBe(original);
    expect(original).toHaveAttribute("src");

    await userEvent.click(card(3));
    await showPart("前奏");
    expect(front()).toBe(original);
  });

  it("does not seek a decoded frame at the same proxy time when changing shots", async () => {
    const shots = fake.timeline(workId).shots;
    shots[2].from = shots[0].from;
    await openFilm();
    const watched = front();
    load(watched);
    const seeks = watchTimes();

    await showPart("主歌");
    expect(front()).toBe(watched);
    expect(seeks(watched)).toEqual([]);
    expect(screen.queryByText(messages.pictureLoading)).toBeNull();
  });

  it("returns to the retained copy that shows the wanted frame, without a seek", () => {
    const { player, videos, store, close } = previewPool(
      [1, 1, 1, 1, 1],
      [{ from: 0 }, { assetId: "asset-0", from: 0.5 }, {}, {}, { assetId: "asset-0", from: 0.5 }],
    );
    load(videos[player.getView().front]);
    const ready = videos[player.getView().next];
    load(ready);
    store.set({ playhead: 2 });
    const seeks = watchTimes();

    store.set({ playhead: 4 });
    expect(videos[player.getView().front]).toBe(ready);
    expect(seeks(ready)).toEqual([]);
    expect(player.getView().picture).toBe(true);
    close();
  });

  // A jump (a card clicked mid-shot, the playhead dragged) to another
  // picture keeps the one on screen until the picture jumped to has its
  // frame: one waiting at its shot's in point showed that frame first (#952).
  describe("through a jump", () => {
    // pool is a player of three one-second shots at 0, 10 and 20 s of
    // their videos, its first two pictures loaded. A seek lasts until the
    // test says it is done (seeked).
    const pool = () => {
      const seeking = new Set<HTMLMediaElement>();
      vi.spyOn(HTMLMediaElement.prototype, "seeking", "get").mockImplementation(function (this: HTMLMediaElement) {
        return seeking.has(this);
      });
      const setTime = found(Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime")?.set, "setter");
      vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation(function (
        this: HTMLMediaElement,
        t: number,
      ) {
        setTime.call(this, t);
        seeking.add(this);
      });
      const made = previewPool(
        [1, 1, 1],
        [
          { from: 0, to: 1, speed: 1 },
          { from: 10, to: 11, speed: 1 },
          { from: 20, to: 21, speed: 1 },
        ],
      );
      const seeked = (video: HTMLVideoElement) =>
        act(() => {
          seeking.delete(video);
          video.dispatchEvent(new Event("seeked"));
        });
      const view = made.player.getView();
      for (const video of [made.videos[view.front], made.videos[view.next]]) {
        seeking.delete(video);
        load(video);
      }
      return { ...made, seeked };
    };

    // frames stands in for requestVideoFrameCallback: tell calls back what
    // a video asked for, with the time of the frame it shows.
    const frames = () => {
      const asked = new Map<HTMLVideoElement, VideoFrameRequestCallback[]>();
      Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", {
        configurable: true,
        value(this: HTMLVideoElement, callback: VideoFrameRequestCallback) {
          asked.set(this, [...(asked.get(this) ?? []), callback]);
          return 0;
        },
      });
      return {
        tell: (video: HTMLVideoElement, mediaTime: number) =>
          act(() => {
            const callbacks = asked.get(video) ?? [];
            asked.delete(video);
            for (const callback of callbacks) callback(0, { mediaTime } as VideoFrameCallbackMetadata);
          }),
        restore: () => Reflect.deleteProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback"),
      };
    };

    it("keeps the picture on screen until the one jumped to is done seeking", () => {
      const { player, videos, store, seeked, close } = pool();
      const before = player.getView().visible;
      store.set({ playhead: 1.5 });
      const view = player.getView();
      const jumped = videos[view.front];
      expect(view.front).not.toBe(before);
      expect(view.visible).toBe(before);
      expect(view.picture).toBe(true);
      expect(jumped.currentTime).toBe(10.5);
      seeked(jumped);
      expect(player.getView().visible).toBe(player.getView().front);
      close();
    });

    it("shows it once the browser shows its frame there: not the one before its seek, nor one of an earlier jump", () => {
      const { tell, restore } = frames();
      try {
        const { player, videos, store, close } = pool();
        const first = player.getView().visible;
        store.set({ playhead: 1.5 });
        const second = videos[player.getView().front];
        store.set({ playhead: 2.5 });
        const third = videos[player.getView().front];
        expect(third).not.toBe(second);
        tell(second, 10.5);
        tell(third, 20);
        expect(player.getView().visible).toBe(first);
        // At 60 fps the frame for 20.5 s starts 3 ms before it.
        tell(third, 20.497);
        expect(videos[player.getView().visible]).toBe(third);
        close();
      } finally {
        restore();
      }
    });

    it("says the shot jumped to failed after its own wait, though the picture before stays on screen meanwhile", () => {
      vi.useFakeTimers();
      try {
        const { player, store, close } = pool();
        player.setWait(1000);
        const first = player.getView().visible;
        store.set({ playhead: 2.5 });
        expect(player.getView().visible).toBe(first);
        expect(player.getView().failed).toBe(false);
        act(() => vi.advanceTimersByTime(1000));
        expect(player.getView().failed).toBe(true);
        expect(player.getView().visible).toBe(player.getView().front);
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    // The next shot's picture has shown its in point already: until its
    // seek into the shot is done, that frame is not the shot's, and the
    // wait for it runs.
    it("says a shot laid ready behind failed when its seek into it does not end, its in point never shown", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, close } = pool();
        player.setWait(1000);
        const before = player.getView().visible;
        store.set({ playhead: 1.5 });
        const jumped = videos[player.getView().front];
        act(() => vi.advanceTimersByTime(999));
        expect(player.getView().visible).toBe(before);
        expect(player.getView().failed).toBe(false);
        act(() => vi.advanceTimersByTime(1));
        expect(player.getView()).toMatchObject({ failed: true, picture: false });
        expect(videos[player.getView().visible]).toBe(jumped);
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    // #1271 review: dragged across shots, the picture follows the playhead
    // at once; where the drag is let go is waited for as a click's jump.
    it("takes a press on the track that does not move as a click: the picture before stays till the one jumped to is there", () => {
      const { player, videos, store, seeked, close } = pool();
      const first = player.getView().visible;
      store.set({ dragging: true });
      store.set({ playhead: 1.5 });
      const jumped = videos[player.getView().front];
      expect(player.getView().visible).toBe(first);
      store.set({ dragging: false });
      expect(player.getView()).toMatchObject({ visible: first, picture: true });
      seeked(jumped);
      expect(videos[player.getView().visible]).toBe(jumped);
      close();
    });

    it("lets the picture follow once a press moves on, from the move", () => {
      const { player, store, close } = pool();
      const first = player.getView().visible;
      store.set({ dragging: true });
      store.set({ playhead: 1.3 });
      expect(player.getView().visible).toBe(first);
      store.set({ playhead: 1.5 });
      expect(player.getView().visible).toBe(player.getView().front);
      expect(player.getView().picture).toBe(true);
      close();
    });

    it("keeps the picture a drag was let go on when its shot is clicked before it got there", () => {
      const { player, videos, store, seeked, close } = pool();
      store.set({ dragging: true });
      store.set({ playhead: 1.3 });
      store.set({ playhead: 1.6 });
      const dragged = videos[player.getView().front];
      store.set({ dragging: false });
      store.set({ playhead: 1.8 });
      expect(videos[player.getView().front]).toBe(dragged);
      expect(videos[player.getView().visible]).toBe(dragged);
      expect(player.getView().picture).toBe(true);
      seeked(dragged);
      expect(player.getView()).toMatchObject({ picture: true, failed: false });
      close();
    });

    it("follows a drag across shots at once, and says no failure however long the drag goes on", () => {
      vi.useFakeTimers();
      try {
        const { player, store, close } = pool();
        player.setWait(1000);
        store.set({ dragging: true });
        store.set({ playhead: 0.5 }); // the press, in the shot on screen
        for (let step = 0; step < 6; step++) {
          store.set({ playhead: 1.1 + step * 0.1 });
          expect(player.getView().visible).toBe(player.getView().front);
          act(() => vi.advanceTimersByTime(300));
        }
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("waits for where a drag is let go, the picture staying on screen, and says the shot failed if it never comes", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        player.setWait(1000);
        store.set({ dragging: true });
        store.set({ playhead: 1.3 });
        store.set({ playhead: 1.6 });
        const dragged = videos[player.getView().front];
        store.set({ dragging: false });
        act(() => vi.advanceTimersByTime(999));
        expect(videos[player.getView().visible]).toBe(dragged);
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        act(() => vi.advanceTimersByTime(1));
        expect(player.getView()).toMatchObject({ failed: true, picture: false });
        // Its frame there comes at last: the shot shows.
        seeked(dragged);
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("lets a drag let go where the picture has its frame show it, with no wait", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        player.setWait(1000);
        store.set({ dragging: true });
        store.set({ playhead: 1.6 });
        seeked(videos[player.getView().front]);
        store.set({ dragging: false });
        act(() => vi.advanceTimersByTime(2000));
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    // #1271 review: playing, the picture kept through a jump does not go on
    // taking the network from the one jumped to. loading says which videos
    // still download.
    const loading = (...videos: HTMLVideoElement[]) =>
      vi.spyOn(HTMLMediaElement.prototype, "networkState", "get").mockImplementation(function (this: HTMLMediaElement) {
        return videos.includes(this as HTMLVideoElement)
          ? HTMLMediaElement.NETWORK_LOADING
          : HTMLMediaElement.NETWORK_IDLE;
      });
    const paint = () => act(() => vi.advanceTimersByTime(40));

    it("playing, holds a still of the picture before in its place, and lets its download go at once", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        const first = videos[player.getView().visible];
        loading(first);
        vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(1280);
        vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(720);
        const drawImage = vi.fn();
        const canvas = document.createElement("canvas");
        Object.defineProperty(canvas, "getContext", { value: () => ({ drawImage }) });
        const detach = player.attachStill(canvas);
        player.play();
        store.set({ playhead: 2.5 });
        const third = videos[player.getView().front];
        expect(drawImage).toHaveBeenCalledWith(first, 0, 0, 1280, 720);
        expect(player.getView()).toMatchObject({ still: true, visible: -1, picture: true });
        paint();
        expect(first).not.toHaveAttribute("src");
        expect(player.getView()).toMatchObject({ still: true, front: videos.indexOf(third) });
        load(third);
        seeked(third);
        expect(player.getView()).toMatchObject({ still: false, visible: videos.indexOf(third), picture: true });
        expect(canvas.width).toBe(0);
        detach();
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("playing without a still, lets the held picture's download go once the one jumped to shows", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        const first = videos[player.getView().visible];
        loading(first);
        player.play();
        store.set({ playhead: 2.5 });
        const third = videos[player.getView().front];
        expect(player.getView().visible).toBe(videos.indexOf(first));
        paint();
        expect(first).toHaveAttribute("src");
        load(third);
        seeked(third);
        paint();
        expect(first).not.toHaveAttribute("src");
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("paused, keeps the picture before and its download through a jump, for a quick return to it", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        const first = videos[player.getView().visible];
        loading(first);
        const canvas = document.createElement("canvas");
        Object.defineProperty(canvas, "getContext", { value: () => ({ drawImage: vi.fn() }) });
        player.attachStill(canvas);
        store.set({ playhead: 2.5 });
        expect(player.getView()).toMatchObject({ still: false, visible: videos.indexOf(first) });
        const third = videos[player.getView().front];
        load(third);
        seeked(third);
        paint();
        expect(first).toHaveAttribute("src");
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    // Paused right after a jump made playing, before its picture is shown:
    // the frame wanted is where the song stopped, not where it was clicked.
    it("shows a jump's picture paused before it landed, at where the song stopped, with no failure", () => {
      const { restore } = frames();
      vi.useFakeTimers();
      try {
        const { player, videos, audio, store, seeked, close } = pool();
        player.setWait(1000);
        player.play();
        const first = player.getView().visible;
        store.set({ playhead: 1.1 });
        const jumped = videos[player.getView().front];
        seeked(jumped);
        Object.defineProperty(jumped, "currentTime", { configurable: true, get: () => 10.5 });
        audio.currentTime = 1.5;
        expect(player.getView().visible).toBe(first);
        // Its frame there is in: it shows at once.
        act(() => player.pause());
        expect(videos[player.getView().visible]).toBe(jumped);
        act(() => vi.advanceTimersByTime(2000));
        expect(player.getView()).toMatchObject({ failed: false, picture: true, playing: false });
        close();
      } finally {
        vi.useRealTimers();
        restore();
      }
    });

    it("lays the next shot when paused after the song went into it, a jump's picture not landed yet", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, audio, store, seeked, close } = pool();
        player.setWait(1000);
        player.play();
        store.set({ playhead: 1.9 });
        audio.currentTime = 2.05;
        act(() => player.pause());
        const third = videos[player.getView().front];
        expect(third.getAttribute("src")).toMatch(/\/asset-2\/proxy/);
        expect(third.currentTime).toBeCloseTo(20.05);
        load(third);
        seeked(third);
        expect(videos[player.getView().visible]).toBe(third);
        act(() => vi.advanceTimersByTime(2000));
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("sends a jump's picture to where the song stopped when paused away from it, and waits for it there", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, audio, store, seeked, close } = pool();
        player.setWait(1000);
        player.play();
        store.set({ playhead: 1.1 });
        const jumped = videos[player.getView().front];
        audio.currentTime = 1.5;
        act(() => player.pause());
        expect(jumped.currentTime).toBeCloseTo(10.5);
        seeked(jumped);
        expect(videos[player.getView().visible]).toBe(jumped);
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the picture held on screen when its own shot is clicked again before the jump is done", () => {
      const { player, videos, store, seeked, close } = pool();
      const first = videos[player.getView().visible];
      store.set({ playhead: 1.5 });
      store.set({ playhead: 0.5 });
      expect(videos[player.getView().front]).toBe(first);
      expect(videos[player.getView().visible]).toBe(first);
      expect(player.getView().picture).toBe(true);
      seeked(first);
      expect(player.getView()).toMatchObject({ picture: true, failed: false });
      close();
    });

    it("on 刷新 through a jump, shows the shot in front loading again rather than the one held", () => {
      const { player, store, close } = pool();
      store.set({ playhead: 1.5 });
      expect(player.getView().visible).not.toBe(player.getView().front);
      act(() => store.set({ reloads: store.get().reloads + 1 }));
      const view = player.getView();
      expect(view).toMatchObject({ visible: view.front, picture: false, failed: false });
      close();
    });

    it("leaves a shot jumped to after another alone when the other's seek ends late", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        player.setWait(1000);
        const first = player.getView().visible;
        store.set({ playhead: 1.5 });
        const second = videos[player.getView().front];
        act(() => vi.advanceTimersByTime(600));
        store.set({ playhead: 2.5 });
        const third = videos[player.getView().front];
        seeked(second);
        act(() => vi.advanceTimersByTime(600));
        expect(player.getView()).toMatchObject({ visible: first, failed: false, picture: true });
        load(third);
        seeked(third);
        expect(videos[player.getView().visible]).toBe(third);
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("shows the shot again on 重试 at the playhead, after its seek failed to end", () => {
      vi.useFakeTimers();
      try {
        const { player, videos, store, seeked, close } = pool();
        player.setWait(1000);
        store.set({ playhead: 1.5 });
        const jumped = videos[player.getView().front];
        act(() => vi.advanceTimersByTime(1000));
        expect(player.getView().failed).toBe(true);
        act(() => player.retryPicture());
        expect(jumped.getAttribute("src")).toMatch(/\?retry=1$/);
        expect(jumped.currentTime).toBe(10.5);
        load(jumped);
        seeked(jumped);
        expect(videos[player.getView().visible]).toBe(jumped);
        expect(player.getView()).toMatchObject({ failed: false, picture: true });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not say a shot failed while the network is down, its seek not ended, nor keep another shot's picture", () => {
      vi.useFakeTimers();
      try {
        const { player, store, close } = pool();
        player.setWait(1000);
        player.setOffline(true);
        store.set({ playhead: 1.5 });
        act(() => vi.advanceTimersByTime(2000));
        const view = player.getView();
        expect(view).toMatchObject({ failed: false, picture: false, visible: view.front });
        close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("shows a shot jumped to while playing once its frame comes late, at the song's time, and plays on with the song", async () => {
      const { tell, restore } = frames();
      try {
        const { player, videos, audio, store, seeked, close } = pool();
        player.play();
        const first = player.getView().visible;
        store.set({ playhead: 1.5 });
        const jumped = videos[player.getView().front];
        expect(player.getView().visible).toBe(first);
        // The in point it showed is not the shot's frame; one the song has
        // gone past since the click, played on from where it was sent, is.
        tell(jumped, 10);
        expect(player.getView().visible).toBe(first);
        seeked(jumped);
        tell(jumped, 10.75);
        expect(videos[player.getView().visible]).toBe(jumped);
        expect(player.getView()).toMatchObject({ failed: false, picture: true, playing: true });
        audio.currentTime = 1.9;
        await act(() => new Promise((done) => requestAnimationFrame(done)));
        expect(jumped.currentTime).toBeCloseTo(10.9);
        expect(videos[player.getView().visible]).toBe(jumped);
        close();
      } finally {
        restore();
      }
    });

    // A hidden <video> may tell no frame at all, and the fallback's timer
    // may run late (a busy page, a tab in the background): by then the
    // picture has played on with the song, well past where it was sent.
    it("shows a shot jumped to while playing when the fallback runs late, its picture gone on with the song", () => {
      const { restore } = frames();
      vi.useFakeTimers();
      try {
        const { player, videos, audio, store, seeked, close } = pool();
        player.play();
        const first = player.getView().visible;
        store.set({ playhead: 1.1 });
        const jumped = videos[player.getView().front];
        seeked(jumped);
        expect(player.getView().visible).toBe(first);
        // Before the fallback runs, the song and the picture are 0.6 s on.
        Object.defineProperty(jumped, "currentTime", { configurable: true, get: () => 10.7 });
        audio.currentTime = 1.7;
        act(() => vi.advanceTimersToNextFrame());
        expect(store.get().playhead).toBeCloseTo(1.7);
        expect(player.getView().visible).toBe(first);
        act(() => vi.advanceTimersByTime(100));
        expect(videos[player.getView().visible]).toBe(jumped);
        expect(player.getView()).toMatchObject({ failed: false, picture: true, playing: true });
        close();
      } finally {
        vi.useRealTimers();
        restore();
      }
    });
  });

  it("keeps a decoded foreground proxy through a quick paused return while it is still loading (#952)", () => {
    const { player, videos, store, close } = previewPool([1, 1, 2, 2]);
    const original = videos[player.getView().front];
    load(original);
    vi.spyOn(HTMLMediaElement.prototype, "networkState", "get").mockImplementation(function (this: HTMLMediaElement) {
      return this === original ? HTMLMediaElement.NETWORK_LOADING : HTMLMediaElement.NETWORK_IDLE;
    });
    const sources = vi.spyOn(HTMLMediaElement.prototype, "src", "set");

    store.set({ playhead: 2 });
    expect(original).toHaveAttribute("src");
    store.set({ playhead: 0 });
    expect(videos[player.getView().front]).toBe(original);
    expect(sources.mock.contexts).not.toContain(original);
    close();
  });

  it("retries a failed idle prefetch when promoted to the foreground (#952)", () => {
    const { player, videos, store, close } = previewPool([1, 1, 1]);
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    const staged = found(
      videos.find(
        (video) =>
          video.getAttribute("src")?.endsWith("/proxy") &&
          video !== videos[player.getView().front] &&
          video !== videos[player.getView().next],
      ),
      "staged proxy",
    );
    const url = staged.getAttribute("src");
    load(staged, false);

    store.set({ playhead: 2 });
    expect(videos[player.getView().front]).toBe(staged);
    expect(staged.getAttribute("src")).toBe(`${url}?retry=1`);
    close();
  });

  it("takes the prepared next picture even when the outgoing one is at the same source time", () => {
    const { player, videos, store, close } = previewPool(
      [1, 1],
      [
        { from: 0, to: 1 },
        { assetId: "asset-0", from: 1, to: 2 },
      ],
    );
    const current = videos[player.getView().front];
    const next = videos[player.getView().next];
    current.currentTime = next.currentTime;
    load(current);
    load(next);

    store.set({ playhead: 1 });
    expect(videos[player.getView().front]).toBe(next);
    close();
  });

  it("retries a failed idle prefetch once when it becomes the next shot", () => {
    const { player, videos, store, close } = previewPool([1, 1, 1]);
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    const staged = found(
      videos.find((video) => video.src.endsWith("/asset-2/proxy")),
      "staged proxy",
    );
    const url = staged.getAttribute("src");
    load(staged, false);

    store.set({ playhead: 1 });
    expect(videos[player.getView().next]).toBe(staged);
    expect(staged.getAttribute("src")).toBe(`${url}?retry=1`);
    load(staged, false);
    store.set({ playhead: 1.25 });
    expect(staged.getAttribute("src")).toBe(`${url}?retry=1`);
    close();
  });

  it.each(["pending", "failed", "ready"] as const)(
    "warms ready shots after the %s next proxy's failed request is idle",
    (proxy) => {
      const { player, videos, assets, close } = previewPool([1, 1, 1]);
      const next = videos[player.getView().next];
      let loading = true;
      vi.spyOn(HTMLMediaElement.prototype, "networkState", "get").mockImplementation(function (this: HTMLMediaElement) {
        return this === next && loading ? HTMLMediaElement.NETWORK_LOADING : HTMLMediaElement.NETWORK_IDLE;
      });
      player.setProxies(assets.map((asset, i) => (i === 1 ? { ...asset, proxy } : asset)));
      load(videos[player.getView().front]);
      expect(videos.some((video) => video.src.endsWith("/asset-2/proxy"))).toBe(false);
      loading = false;
      load(next, false);
      expect(videos.some((video) => video.src.endsWith("/asset-2/proxy"))).toBe(true);
      close();
    },
  );

  it("warms another ready shot in the current part as soon as playback is paused (#955)", () => {
    const { player, videos, close } = previewPool([1, 1, 1]);
    const hasThirdProxy = () => videos.some((video) => video.src.endsWith("/asset-2/proxy"));

    player.play();
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    expect(player.getView().playing).toBe(true);
    expect(hasThirdProxy()).toBe(false);

    player.pause();

    expect(hasThirdProxy()).toBe(true);
    close();
  });

  it("does not warm the previous part when the song crosses a part boundary before pausing (#955)", () => {
    const { player, videos, audio, store, close } = previewPool([1, 1, 1, 2]);

    player.play();
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    // The clock advanced without a timeupdate or animation frame yet.
    audio.currentTime = 3;
    player.pause();

    expect(store.get().activePart).toBe(2);
    expect(videos.some((video) => video.src.endsWith("/asset-2/proxy"))).toBe(false);
    close();
  });

  it("resumes warming ready shots when the playhead is released at the same time", () => {
    const { player, videos, store, close } = previewPool([1, 1, 1]);
    store.set({ dragging: true });
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    expect(videos.some((video) => video.src.endsWith("/asset-2/proxy"))).toBe(false);

    store.set({ dragging: false });
    expect(videos.some((video) => video.src.endsWith("/asset-2/proxy"))).toBe(true);
    close();
  });

  it("makes room for the new part's prefetch when the retained pool is full (#952)", () => {
    const setSource = found(Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src")?.set, "setter");
    vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (
      this: HTMLMediaElement,
      url: string,
    ) {
      loaded.delete(this);
      setSource.call(this, url);
    });
    const { player, videos, store, close } = previewPool([1, 1, 1, 1, 1, 1, 2, 2, 2]);
    const pictureFor = (index: number) =>
      videos.find((video) => video.getAttribute("src")?.endsWith(`/asset-${index}/proxy`));
    for (let shot = 0; shot < 6; shot++) load(found(pictureFor(shot), `proxy ${shot}`));

    store.set({ playhead: 6 });
    load(videos[player.getView().front]);
    load(videos[player.getView().next]);
    expect(pictureFor(8)).toBeDefined();
    close();
  });

  it("keeps the frame it shows through a seek, and plays from where it is paused without one (#846 review)", async () => {
    await openFilm();
    for (const picture of pictures()) load(picture);
    // As Chromium does: setting currentTime drops readyState to
    // HAVE_METADATA at once, until the seek is done.
    const setTime = found(Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime")?.set, "setter");
    const seeks = new Map<HTMLMediaElement, number[]>();
    vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation(function (
      this: HTMLMediaElement,
      t: number,
    ) {
      setTime.call(this, t);
      seeks.set(this, [...(seeks.get(this) ?? []), t]);
      if (this instanceof HTMLVideoElement) loaded.set(this, HTMLMediaElement.HAVE_METADATA);
    });
    const player = screen.getByRole("region", { name: messages.player });
    const first = front();
    const behind = back();

    // Play pressed where the picture is paused: no seek, so no grey.
    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    expect(seeks.get(first)).toBeUndefined();
    expect(within(player).queryByText(messages.pictureLoading)).toBeNull();

    // A jump within the shot: one seek of the picture in front, none of the
    // one waiting behind, and the last frame stays up meanwhile.
    // (jsdom's picture does not move on: here it is put back with the song.)
    songAt(1.2);
    seeks.clear();
    await userEvent.click(card(1));
    expect(front()).toBe(first);
    expect(seeks.get(first)).toEqual([fake.timeline(workId).shots[0].from]);
    expect(seeks.get(behind)).toBeUndefined();
    expect(within(player).queryByText(messages.pictureLoading)).toBeNull();

    // Dragged within the shot: one seek a move, none behind, still no grey.
    // jsdom lays nothing out: each card's column is 100 px wide, in slot order.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const left = this.dataset.slot ? (Number(this.dataset.slot) - 1) * 100 : 0;
      return { left, right: left + 100, width: 100, x: left, top: 0, bottom: 96, height: 96, y: 0 } as DOMRect;
    });
    const band = found(card(1).parentElement?.querySelector("[data-drag]"), "band");
    const row = found(band.closest("[data-slot]")?.parentElement, "row");
    fireEvent.pointerDown(band, { clientX: 30, pointerId: 3 });
    fireEvent.pointerMove(row, { clientX: 60, pointerId: 3 });
    fireEvent.pointerUp(row, { clientX: 60, pointerId: 3 });
    expect(playhead()).toHaveTextContent(/^0:01\.2$/);
    expect(seeks.get(first)).toHaveLength(3);
    expect(seeks.get(behind)).toBeUndefined();
    expect(within(player).queryByText(messages.pictureLoading)).toBeNull();
  });

  it("waits for another shot of the same video, and says it failed when its seek never ends (#919 review)", async () => {
    // The film's shots are all of one video (a.mp4): 主歌's first shot has
    // the address the picture in front has, at another time.
    const shot = fake.timeline(workId).shots[2];
    shot.from = 1.25;
    shot.to = 3.25;
    await openFilm(400);
    for (const picture of pictures()) load(picture);
    // As Chromium does: setting currentTime drops readyState to
    // HAVE_METADATA at once, until the seek is done; here it never is.
    const setTime = found(Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime")?.set, "setter");
    vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation(function (
      this: HTMLMediaElement,
      t: number,
    ) {
      setTime.call(this, t);
      if (this instanceof HTMLVideoElement) loaded.set(this, HTMLMediaElement.HAVE_METADATA);
    });
    const player = screen.getByRole("region", { name: messages.player });
    const address = front().getAttribute("src");
    expect(within(player).queryByText(messages.pictureLoading)).toBeNull();

    // The frame on screen is the shot before's: 加载中, then after the wait it failed.
    await showPart("主歌");
    expect(front().getAttribute("src")).toBe(address);
    expect(front().currentTime).toBe(shot.from);
    expect(within(player).getByText(messages.pictureLoading)).toBeInTheDocument();
    expect(await within(player).findByText(messages.pictureFailed)).toBeInTheDocument();

    // Its seek done at last: the shot shows.
    load(front());
    expect(within(player).queryByText(messages.pictureLoading)).toBeNull();
    expect(within(player).queryByText(messages.pictureFailed)).toBeNull();
  });

  it("plays the film from where in the song it starts", async () => {
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/song", ({ params, response }) =>
        response(200).json({ ...fake.songStructure(params.projectId), from: 10 }),
      ),
    );
    await openFilm();
    await waitFor(() => expect(song().currentTime).toBe(10));
    expect(playhead()).toHaveTextContent(/^0:00\.0$/);
    await userEvent.click(screen.getByRole("button", { name: messages.play }));
    songAt(14.4);
    expect(playhead()).toHaveTextContent(/^0:04\.4$/);
    expect(screen.getByText(messages.playingShot("主歌", 3))).toBeInTheDocument();
    await userEvent.click(card(5));
    expect(song().currentTime).toBe(18);
  });

  it("lets the song and the pictures go when the page is left", async () => {
    // jsdom loads nothing, so its elements are always empty; a browser's would be idle by now.
    vi.spyOn(HTMLMediaElement.prototype, "networkState", "get").mockReturnValue(HTMLMediaElement.NETWORK_IDLE);
    await openFilm();
    await userEvent.click(screen.getByRole("button", { name: messages.play }));
    const media = [song(), ...pictures()];
    expect([song(), front(), back()].every((element) => element.hasAttribute("src"))).toBe(true);
    expect(playing.has(song())).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: messages.back }));
    expect(await screen.findByRole("button", { name: fake.project(workId).name })).toBeInTheDocument();
    for (const element of media) {
      expect(element.hasAttribute("src")).toBe(false);
      expect(playing.has(element)).toBe(false);
    }
  });

  it("plays a shot slowed past 1/16 at 1/16, then holds its last frame to the end of its slot", async () => {
    const timeline = fake.timeline(workId);
    // Slot 2 (2–4 s) takes 0.06 s of its video: 1/33 speed, slower than a browser plays.
    const slowed: Timeline = {
      ...timeline,
      shots: timeline.shots.map((shot) => (shot.slot === 2 ? { ...shot, from: 1, to: 1.06, speed: 0.03 } : shot)),
    };
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/timeline", ({ response }) => response(200).json(slowed)),
    );
    await openFilm();
    await userEvent.click(screen.getByRole("button", { name: messages.play }));
    songAt(2.5);
    expect(front().playbackRate).toBe(SLOWEST);
    // It plays on from its in point, where it waited: 0.03 s behind the song is within the drift allowed.
    expect(front().currentTime).toBe(1);
    expect(playing.has(front())).toBe(true);
    // 0.06 s of video at 1/16 lasts 0.96 s: from 2.96 s on it holds.
    songAt(3.2);
    expect(front().currentTime).toBe(1.06);
    expect(playing.has(front())).toBe(false);
    expect(playing.has(song())).toBe(true);
    // The next shot plays at its own speed.
    songAt(4.1);
    expect(front().playbackRate).toBe(1);
    expect(playing.has(front())).toBe(true);
  });

  it("plays again from the first changed shot after an edit", async () => {
    await openFilm();
    await showPart("主歌");
    await userEvent.click(card(4));
    const panel = screen.getByRole("region", { name: messages.thisShot });
    await waitFor(() => expect(within(panel).getAllByRole("button", { name: /^候选 \d$/ })).toHaveLength(6));
    await userEvent.click(screen.getByRole("button", { name: messages.play }));
    songAt(7.2);

    // The first candidate is the video's piece from 1 s: slot 4 (6–8 s) plays it from its start.
    await userEvent.click(within(panel).getAllByRole("button", { name: /^候选 \d$/ })[0]);
    expect(await screen.findByText(messages.done.replace(4))).toBeInTheDocument();
    await waitFor(() => expect(front().currentTime).toBe(1));
    expect(song().currentTime).toBe(6);
    expect(playhead()).toHaveTextContent(/^0:06\.0$/);
    expect(playing.has(song())).toBe(true);
  });

  it("moves a shot dragged along its part to the card it is let go on, and takes no click from the drag", async () => {
    await openFilm();
    await showPart("主歌");
    const before = fake.timeline(workId);
    const part = before.parts.find((p) => p.label === "主歌");
    const slots = before.shots.filter((shot) => shot.part === part?.index).map((shot) => shot.slot);
    const [first, last] = [slots[0], slots[slots.length - 1]];
    const moved = before.shots.find((shot) => shot.slot === first)?.beat;
    // jsdom lays every card at 0: a drag rightwards passes them all.
    fireEvent.pointerDown(card(first), { clientX: 10, pointerId: 7, button: 0 });
    fireEvent.pointerMove(window, { clientX: 14, pointerId: 7 });
    expect(card(first)).not.toHaveAttribute("data-lifted");
    fireEvent.pointerMove(window, { clientX: 300, pointerId: 7 });
    expect(card(first)).toHaveAttribute("data-lifted");
    fireEvent.pointerUp(window, { clientX: 300, pointerId: 7 });
    fireEvent.click(card(first));
    expect(await screen.findByText(messages.done.move_shot(last))).toBeInTheDocument();
    const after = fake.timeline(workId).shots;
    expect(after.find((shot) => shot.slot === last)?.beat).toBe(moved);
    expect(after.find((shot) => shot.slot === first)?.beat).toBe(
      before.shots.find((shot) => shot.slot === slots[1])?.beat,
    );
    expect(card(first)).toHaveAttribute("aria-pressed", "false");

    // A release the card locks under has no click after it: the next press
    // and click of the member's selects (#963 review).
    const revision = fake.timeline(workId).revision;
    // The first drag settled: the card is free and stands where it lies.
    await waitFor(() => expect(card(first)).toBeEnabled());
    await waitFor(() => expect(card(first).style.transform).toBe(""));
    fireEvent.pointerDown(card(first), { clientX: 10, pointerId: 12, button: 0 });
    fireEvent.pointerMove(window, { clientX: 300, pointerId: 12 });
    fireEvent.pointerUp(window, { clientX: 300, pointerId: 12 });
    await waitFor(() => expect(fake.timeline(workId).revision).toBeGreaterThan(revision));
    await waitFor(() => expect(card(first)).not.toHaveAttribute("data-lifted"));
    await waitFor(() => expect(card(first)).toBeEnabled());
    fireEvent.pointerDown(card(first), { clientX: 10, pointerId: 13, button: 0 });
    fireEvent.pointerUp(window, { clientX: 10, pointerId: 13 });
    fireEvent.click(card(first));
    expect(card(first)).toHaveAttribute("aria-pressed", "true");
  });

  it("drops a card drag the track goes or locks under, moving nothing (#963 review)", async () => {
    const client = new QueryClient();
    client.setQueryData(keys.timeline(workId), fake.timeline(workId));
    client.setQueryData(keys.song(workId), fake.songStructure(workId));
    const cutStore = createCutStore({ mode: "ready" });
    const before = fake.timeline(workId).revision;
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <CutProvider store={cutStore}>
            <ShotTrack workId={workId} />
          </CutProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    // The film starts exporting under a drag: the card drops back.
    fireEvent.pointerDown(card(1), { clientX: 10, pointerId: 8, button: 0 });
    fireEvent.pointerMove(window, { clientX: 300, pointerId: 8 });
    expect(card(1)).toHaveAttribute("data-lifted");
    act(() => cutStore.set({ mode: "exporting" }));
    expect(card(1)).not.toHaveAttribute("data-lifted");
    fireEvent.pointerUp(window, { clientX: 300, pointerId: 8 });
    act(() => cutStore.set({ mode: "ready" }));
    // The browser cancels the gesture past another card: nothing moves, and
    // the next click is the member's.
    fireEvent.pointerDown(card(1), { clientX: 10, pointerId: 10, button: 0 });
    fireEvent.pointerMove(window, { clientX: 300, pointerId: 10 });
    fireEvent.pointerCancel(window, { pointerId: 10 });
    expect(card(1)).not.toHaveAttribute("data-lifted");
    fireEvent.click(card(1));
    expect(cutStore.get().selectedSlot).toBe(1);
    act(() => cutStore.set(select(null)));
    // The film plays into the next part under a drag: it is dropped.
    fireEvent.pointerDown(card(1), { clientX: 10, pointerId: 11, button: 0 });
    fireEvent.pointerMove(window, { clientX: 300, pointerId: 11 });
    act(() => cutStore.set({ activePart: 2 }));
    fireEvent.pointerUp(window, { clientX: 300, pointerId: 11 });
    act(() => cutStore.set({ activePart: 1 }));
    // Another tab changes the film under a drag: the shots held are not the
    // ones there now, and it is dropped.
    fireEvent.pointerDown(card(1), { clientX: 10, pointerId: 14, button: 0 });
    fireEvent.pointerMove(window, { clientX: 300, pointerId: 14 });
    act(() => client.setQueryData(keys.timeline(workId), { ...fake.timeline(workId), revision: before + 1 }));
    await waitFor(() => expect(card(1)).not.toHaveAttribute("data-lifted"));
    fireEvent.pointerUp(window, { clientX: 300, pointerId: 14 });
    // The member leaves the page holding a card, and lets go after.
    fireEvent.pointerDown(card(1), { clientX: 10, pointerId: 9, button: 0 });
    fireEvent.pointerMove(window, { clientX: 300, pointerId: 9 });
    unmount();
    fireEvent.pointerUp(window, { clientX: 300, pointerId: 9 });
    await new Promise((settled) => setTimeout(settled, 50));
    expect(fake.timeline(workId).revision).toBe(before);
  });
});

// The server makes each video's proxy ahead of time, which takes minutes:
// the film page waits for it (docs/architecture/venus-preview-proxy.md,
// decision 7). The film here is made of three videos taking turns: a in
// slot 1, b in slot 2, c in slot 3, a again in slot 4.
describe("while a video's proxy is being made (#937)", () => {
  let a: string;
  let b: string;
  let c: string;
  // reads counts the reads of the video list.
  let reads: () => number;

  beforeEach(() => {
    fake = new VenusFake();
    server.use(...videocutHandlers(fake, http));
    workId = fake.made("k", [
      { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
      { name: "b.mp4", size: 2000, modifiedAt: "2026-11-20T09:00:00Z", read: true, duration: 8 },
      { name: "c.mp4", size: 3000, modifiedAt: "2026-11-20T10:00:00Z", read: true, duration: 8 },
    ]).id;
    const shots = fake.timeline(workId).shots;
    [a, b, c] = shots.map((shot) => shot.assetId);
    const list = vi.spyOn(fake, "assetsOf");
    reads = () => list.mock.calls.length;
  });

  const pause = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

  // stopsReading: once the answer last read is taken in, the list is not read again.
  async function stopsReading() {
    await pause(100);
    const settled = reads();
    await pause(200);
    expect(reads()).toBe(settled);
  }

  it("asks for a shot's proxy not made yet, says 加载中 past the wait, and loads it again once made", async () => {
    fake.setProxy(workId, a, "pending");
    await openFilm(50);
    const player = screen.getByRole("region", { name: messages.player });
    // Asked for all the same, as the one watched: the server moves it up its queue.
    expect(front().getAttribute("src")).toMatch(/\/proxy$/);
    // The browser is told 409; nothing fails, and nothing is asked again.
    load(front(), false);
    await pause(200);
    expect(within(player).getByText(messages.pictureLoading)).toBeInTheDocument();
    expect(within(player).queryByText(messages.pictureFailed)).toBeNull();
    expect(front().getAttribute("src")).toMatch(/\/proxy$/);
    // The video list is read again while it waits.
    expect(reads()).toBeGreaterThan(2);

    // Made: the shot is loaded again from a new address, and shows.
    fake.setProxy(workId, a, "ready");
    await waitFor(() => expect(front().getAttribute("src")).toMatch(/\/proxy\?retry=1$/));
    expect(within(player).getByText(messages.pictureLoading)).toBeInTheDocument();
    load(front());
    expect(within(player).queryByText(messages.pictureLoading)).toBeNull();
    // Nothing waits any more: the list is not read again.
    await stopsReading();
  });

  it("says 这段画面加载失败 at once when the proxy could not be made, and counts no failure towards 联系我们", async () => {
    // The server gives up on it after two more reads of the list.
    fake.setProxy(workId, a, "pending", { to: "failed", looks: 2 });
    await openFilm(60_000);
    const player = screen.getByRole("region", { name: messages.player });
    load(front(), false);
    expect(within(player).getByText(messages.pictureLoading)).toBeInTheDocument();
    // Long before the wait of a minute.
    expect(await within(player).findByText(messages.pictureFailed)).toBeInTheDocument();
    await userEvent.click(within(player).getByRole("button", { name: messages.retry }));
    await userEvent.click(within(player).getByRole("button", { name: messages.retry }));
    expect(within(player).getByText(messages.pictureFailed)).toBeInTheDocument();
    expect(screen.queryByText(messages.tooManyRetries)).toBeNull();
  });

  it("reads the list again for the next shot's proxy, and asks for it again as the one watched once it is in front", async () => {
    fake.setProxy(workId, b, "pending");
    await openFilm(50);
    const player = screen.getByRole("region", { name: messages.player });
    load(front());
    const behind = back();
    expect(behind.getAttribute("src")).toMatch(/\/proxy\?prefetch=1$/);
    load(behind, false);
    await waitFor(() => expect(reads()).toBeGreaterThan(2));

    // Played into it: 加载中, asked for again without prefetch, and no failure past the wait.
    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    songAt(2.1);
    expect(front()).toBe(behind);
    expect(behind.getAttribute("src")).toMatch(/\/proxy\?retry=1$/);
    load(behind, false);
    await pause(200);
    expect(within(player).getByText(messages.pictureLoading)).toBeInTheDocument();
    expect(within(player).queryByText(messages.pictureFailed)).toBeNull();
    expect(playing.has(song())).toBe(true);

    fake.setProxy(workId, b, "ready");
    await waitFor(() => expect(behind.getAttribute("src")).toMatch(/\/proxy\?retry=2$/));
    load(behind);
    expect(within(player).queryByText(messages.pictureLoading)).toBeNull();
  });

  it("loads the next shot again once its proxy is made, no longer as a prefetch", async () => {
    fake.setProxy(workId, b, "pending");
    await openFilm(50);
    const behind = back();
    load(behind, false);
    fake.setProxy(workId, b, "ready");
    await waitFor(() => expect(behind.getAttribute("src")).toMatch(/\/proxy\?retry=1$/));
  });

  it("leaves a picture that loaded while the list said its proxy was not made", async () => {
    fake.setProxy(workId, b, "pending");
    await openFilm(50);
    const player = screen.getByRole("region", { name: messages.player });
    load(front());
    const behind = back();
    expect(behind.getAttribute("src")).toMatch(/\/proxy\?prefetch=1$/);
    // Made before the list says so: the video comes all the same.
    load(behind);

    // Played into it while the list still says pending: it plays on from
    // what it has, not asked for again.
    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    songAt(2.1);
    expect(front()).toBe(behind);
    expect(behind.getAttribute("src")).toMatch(/\/proxy\?prefetch=1$/);
    expect(within(player).queryByText(messages.pictureLoading)).toBeNull();

    // The list says it is made at last: nothing is loaded again, and the
    // list is no longer read.
    const before = reads();
    fake.setProxy(workId, b, "ready");
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await stopsReading();
    expect(behind.getAttribute("src")).toMatch(/\/proxy\?prefetch=1$/);
    expect(within(player).queryByText(messages.pictureLoading)).toBeNull();
  });

  it("asks for the next shot as the one watched would once its proxy is known to be made", async () => {
    await openFilm();
    await waitFor(() => expect(reads()).toBe(1));
    await pause(50);
    // Slot 2 in front, c's laid behind: made, as the list says, it takes
    // the address the shot watched would, and the browser keeps one copy.
    await userEvent.click(card(2));
    const behind = back();
    expect(behind.getAttribute("src")).toMatch(new RegExp(`/assets/${encodeURIComponent(c)}/proxy$`));
  });

  it("stops reading the list while the window is minimized, and reads it again once it is back", async () => {
    fake.setProxy(workId, a, "pending");
    await openFilm(60_000, true);
    await waitFor(() => expect(reads()).toBeGreaterThan(2));
    // The desktop hides a minimized window's frame and keeps the page mounted.
    const frame = found(document.querySelector<HTMLElement>("[data-window-id]"), "window");
    act(() => frame.setAttribute("hidden", ""));
    await stopsReading();
    act(() => frame.removeAttribute("hidden"));
    const restored = reads();
    await waitFor(() => expect(reads()).toBeGreaterThan(restored + 1));
  });

  it("does not read the list again while no shot showing or next waits", async () => {
    // c's is slot 3: neither the shot showing nor the next.
    fake.setProxy(workId, a, "ready");
    fake.setProxy(workId, b, "ready");
    fake.setProxy(workId, c, "pending");
    await openFilm(60_000);
    await waitFor(() => expect(reads()).toBe(1));
    await pause(300);
    expect(reads()).toBe(1);
    // Slot 2 showing, c's is next: it is read again.
    await userEvent.click(card(2));
    await waitFor(() => expect(reads()).toBeGreaterThan(2));
  });
});

describe("the shot track (M6-2)", () => {
  it("shows the part's cards by length, with the part's name, times and count", async () => {
    await openFilm();
    await showPart("主歌");
    expect(within(shotTrack()).getByText("主歌", { ignore: "script, style, button" })).toBeInTheDocument();
    expect(within(shotTrack()).getByText("0:04–0:14")).toBeInTheDocument();
    expect(within(shotTrack()).getByText(messages.shotCount(5))).toBeInTheDocument();
    const cards = within(shotTrack()).getAllByRole("button");
    expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual([3, 4, 5, 6, 7].map(messages.shot));
    // Each card: its number in the film, its length and its first frame.
    expect(within(card(5)).getByText("5")).toBeInTheDocument();
    expect(within(card(5)).getByText("2秒")).toBeInTheDocument();
    // Plain text over the frame, no dark block behind (PRD v0.1).
    for (const text of ["5", "2秒"]) {
      expect(getComputedStyle(within(card(5)).getByText(text)).backgroundColor).not.toBe("rgba(0, 0, 0, 0.55)");
    }
    expect(card(5).querySelector("img")?.getAttribute("src")).toMatch(/\/frame\?t=0$/);
    // By length, and never narrower than 48 px.
    const column = found(card(5).parentElement, "column");
    expect(column.style.flexGrow).toBe("2");
    expect(getComputedStyle(column).minWidth).toBe("48px");
    // The song's beats, a tick each on the band: four in a 2-second slot at
    // 120 a minute (#846 review: they were never handed to the track).
    await waitFor(() => expect(column.querySelectorAll("[data-beat]")).toHaveLength(4));
  });

  it("moves the playhead to a card's start, playing or not, and keeps it selected as the film plays into the next part", async () => {
    await openFilm();
    const player = screen.getByRole("region", { name: messages.player });
    await userEvent.click(card(2));
    expect(playhead()).toHaveTextContent(/^0:02\.0$/);
    expect(song().currentTime).toBe(2);
    expect(within(player).getByRole("button", { name: messages.play })).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: messages.thisShot })).getByText(messages.shot(2)),
    ).toBeInTheDocument();

    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    await userEvent.click(card(1));
    expect(song().currentTime).toBe(0);
    expect(within(player).getByRole("button", { name: messages.pause })).toBeInTheDocument();

    // Into 主歌: the track turns to it, and the song goes on, never sought
    // back; slot 1 stays selected and in the inspector.
    const seeks = watchTimes();
    songAt(4.2);
    expect(seeks(song())).toEqual([4.2]);
    expect(await within(shotTrack()).findByText("主歌", { ignore: "script, style, button" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: messages.shot(1) })).toBeNull();
    expect(card(3)).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: messages.thisShot })).getByText(messages.shot(1)),
    ).toBeInTheDocument();

    // The same card again, or Esc, takes the selection away.
    await showPart("前奏");
    await userEvent.click(card(1));
    expect(card(1)).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(card(2));
    await userEvent.keyboard("{Escape}");
    expect(card(2)).toHaveAttribute("aria-pressed", "false");
  });

  it("pauses while the playhead is dragged, leaves it where let go, and keeps the selection", async () => {
    await openFilm();
    // jsdom lays nothing out: each card's column is 100 px wide, in slot order.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const left = this.dataset.slot ? (Number(this.dataset.slot) - 1) * 100 : 0;
      return { left, right: left + 100, width: 100, x: left, top: 0, bottom: 96, height: 96, y: 0 } as DOMRect;
    });
    const player = screen.getByRole("region", { name: messages.player });
    await userEvent.click(card(1));
    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    songAt(0.5);
    const band = found(card(2).parentElement?.querySelector("[data-drag]"), "band");
    const row = found(band.closest("[data-slot]")?.parentElement, "row");

    fireEvent.pointerDown(band, { clientX: 150, pointerId: 1 });
    expect(within(player).getByRole("button", { name: messages.play })).toBeInTheDocument();
    expect(playing.has(song())).toBe(false);
    expect(playhead()).toHaveTextContent(/^0:03\.0$/);
    fireEvent.pointerMove(row, { clientX: 60, pointerId: 1 });
    expect(playhead()).toHaveTextContent(/^0:01\.2$/);
    fireEvent.pointerUp(row, { clientX: 60, pointerId: 1 });
    fireEvent.pointerMove(row, { clientX: 180, pointerId: 1 });
    expect(playhead()).toHaveTextContent(/^0:01\.2$/);
    expect(song().currentTime).toBeCloseTo(1.2);
    expect(card(1)).toHaveAttribute("aria-pressed", "true");

    // The playhead itself drags too; past the part's end it stays in the part.
    const knob = found(shotTrack().querySelector("[data-playhead]"), "playhead");
    fireEvent.pointerDown(knob, { clientX: 260, pointerId: 2 });
    expect(playhead()).toHaveTextContent(/^0:03\.9$/);
    expect(within(shotTrack()).getByText("前奏", { ignore: "script, style, button" })).toBeInTheDocument();
  });

  it("puts the playhead where a card is clicked, and leaves it when the click takes the selection off", async () => {
    await openFilm();
    // jsdom lays nothing out: every card is 100 px wide from 0.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => ({ left: 0, right: 100, width: 100, x: 0, top: 0, bottom: 96, height: 96, y: 0 }) as DOMRect,
    );
    // Slot 2 is 2–4 s: its middle is 3 s.
    fireEvent.click(card(2), { clientX: 50, detail: 1 });
    expect(card(2)).toHaveAttribute("aria-pressed", "true");
    expect(playhead()).toHaveTextContent(/^0:03\.0$/);
    fireEvent.click(card(2), { clientX: 90, detail: 1 });
    expect(card(2)).toHaveAttribute("aria-pressed", "false");
    expect(playhead()).toHaveTextContent(/^0:03\.0$/);
  });

  it("keeps the current card in sight: playing, a card clicked, the playhead dragged", async () => {
    // jsdom lays nothing out: the row shows 250 px, its cards are 100 px
    // wide side by side, moved by how far the row is scrolled.
    const scrolled = new WeakMap<Element, number>();
    vi.spyOn(Element.prototype, "scrollLeft", "get").mockImplementation(function (this: Element) {
      return scrolled.get(this) ?? 0;
    });
    vi.spyOn(Element.prototype, "scrollLeft", "set").mockImplementation(function (this: Element, left: number) {
      scrolled.set(this, left);
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const parent = this.parentElement;
      let left = 0;
      let width = 0;
      if (this.dataset.slot && parent) {
        left = Array.from(parent.children).indexOf(this) * 100 - (scrolled.get(parent) ?? 0);
        width = 100;
      } else if (this.querySelector(":scope > [data-slot]")) width = 250;
      return { left, right: left + width, width, x: left, top: 0, bottom: 96, height: 96, y: 0 } as DOMRect;
    });
    await openFilm();
    const player = screen.getByRole("region", { name: messages.player });
    await userEvent.click(within(player).getByRole("button", { name: messages.play }));
    const row = () => found(card(3).parentElement?.parentElement, "row");
    const scrollTo = (left: number) =>
      act(() => {
        row().scrollLeft = left;
      });

    // Playing, 主歌 (slots 3–7): 3 and 4 are in sight; 5 is past the row's
    // right edge, and the row scrolls the least that shows it.
    songAt(4.1);
    songAt(6.1);
    expect(row().scrollLeft).toBe(0);
    songAt(8.1);
    expect(row().scrollLeft).toBe(50);

    // Paused, a card clicked out of sight scrolls too (PRD v0.2: 点卡).
    await userEvent.click(within(player).getByRole("button", { name: messages.pause }));
    scrollTo(0);
    await userEvent.click(card(7));
    expect(row().scrollLeft).toBe(250);

    // Off the left edge: back to the row's left edge.
    await userEvent.click(card(3));
    expect(row().scrollLeft).toBe(0);

    // The playhead dragged into a card out of sight scrolls it in (拖播放头).
    const band = found(card(6).parentElement?.querySelector("[data-drag]"), "band");
    fireEvent.pointerDown(band, { clientX: 320, pointerId: 1 });
    expect(playhead()).toHaveTextContent(/^0:10\./);
    expect(row().scrollLeft).toBe(150);
    fireEvent.pointerUp(row(), { clientX: 320, pointerId: 1 });

    // A card in sight scrolls nothing.
    await userEvent.click(card(5));
    expect(row().scrollLeft).toBe(150);
  });

  it("gives way, 1023 wide and less, to the tool row's part name, times and count (the prototype)", () => {
    let hidden = false;
    const visit = (rules: CSSRuleList, narrow: boolean) => {
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSStyleRule && narrow && rule.selectorText === `.${tracks.tools} > :not([data-parts])`) {
          hidden = rule.style.display === "none";
        } else if ("cssRules" in rule && /^@container\s+venus\s+\(max-width:\s*1021px\)/.test(rule.cssText)) {
          visit(rule.cssRules as CSSRuleList, true);
        }
      }
    };
    for (const sheet of Array.from(document.styleSheets)) visit(sheet.cssRules, false);
    expect(hidden).toBe(true);
  });

  it("ends a drag the track cannot finish: when it goes, or when the film starts exporting", () => {
    const client = new QueryClient();
    client.setQueryData(keys.timeline(workId), fake.timeline(workId));
    const store = createCutStore({ mode: "ready" });
    const track = () => (
      <QueryClientProvider client={client}>
        <ToastProvider>
          <CutProvider store={store}>
            <ShotTrack workId={workId} />
          </CutProvider>
        </ToastProvider>
      </QueryClientProvider>
    );
    const band = () => found(card(1).parentElement?.querySelector("[data-drag]"), "band");

    // Gone mid-drag, as when the film is made again: no pointerup comes.
    const { unmount } = render(track());
    fireEvent.pointerDown(band(), { clientX: 10, pointerId: 1 });
    expect(store.get().dragging).toBe(true);
    unmount();
    expect(store.get().dragging).toBe(false);

    // The film starts exporting mid-drag.
    render(track());
    fireEvent.pointerDown(band(), { clientX: 10, pointerId: 2 });
    expect(store.get().dragging).toBe(true);
    act(() => store.set({ mode: "exporting" }));
    expect(store.get().dragging).toBe(false);
  });

  it("draws a tick for each of the song's beats (#846 review)", () => {
    const client = new QueryClient();
    const timeline = fake.timeline(workId);
    client.setQueryData(keys.timeline(workId), timeline);
    client.setQueryData(keys.song(workId), {
      ...fake.songStructure(workId),
      beats: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5],
    });
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <CutProvider store={createCutStore({ mode: "ready" })}>
            <ShotTrack workId={workId} />
          </CutProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    const ticks = (slot: number) => found(card(slot).parentElement, "column").querySelectorAll("[data-beat]");
    expect(ticks(1)).toHaveLength(4);
    expect(ticks(2)).toHaveLength(4);
    expect((ticks(1)[1] as HTMLElement).style.left).toBe("25%");
  });

  it("puts the band over the card of each shot, and one playhead down both, whatever the shots' lengths (#846 C5)", () => {
    // The cards' widths go by their lengths, 48 px at least. 前奏 here: a
    // half-second shot and a three-and-a-half-second one. The music is no
    // longer drawn over them (the meeting of 12-08).
    const client = new QueryClient();
    const made = fake.timeline(workId);
    const shots = made.shots.map((shot) =>
      shot.slot === 1 ? { ...shot, end: 0.5 } : shot.slot === 2 ? { ...shot, start: 0.5 } : shot,
    );
    client.setQueryData(keys.timeline(workId), { ...made, shots });
    client.setQueryData(keys.song(workId), fake.songStructure(workId));
    const cutStore = createCutStore({ mode: "ready" });
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <CutProvider store={cutStore}>
            <ShotTrack workId={workId} />
          </CutProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    const column = (slot: number) => found(card(slot).parentElement, "column");
    for (const [slot, grow] of [
      [1, "0.5"],
      [2, "3.5"],
    ] as const) {
      // The band is the column's top, as wide as its card.
      expect(column(slot).firstElementChild).toHaveClass(tracks.band);
      expect(column(slot).style.flexGrow).toBe(grow);
      expect(getComputedStyle(column(slot)).minWidth).toBe("48px");
    }
    expect(within(shotTrack()).queryByText("音乐")).toBeNull();
    expect(shotTrack().querySelector("[data-energy]")).toBeNull();

    // One playhead, in the column of its moment, from the column's top (the
    // band) to its bottom (the card).
    act(() => cutStore.set({ playhead: 2.25 }));
    const heads = shotTrack().querySelectorAll<HTMLElement>("[data-playhead]");
    expect(heads).toHaveLength(1);
    expect(heads[0].parentElement).toBe(column(2));
    expect(heads[0].style.left).toBe("50%");
    expect(getComputedStyle(heads[0]).top).toBe("0px");
    expect(getComputedStyle(heads[0]).bottom).toBe("0px");
  });
});

describe("the parts' names and summaries (the meeting of 12-08)", () => {
  it("names the part showing by its section and says what it shows, and the parts' overview keeps its own playhead", async () => {
    await openFilm();
    // The tool row's name (its chips, hidden this wide, say the same).
    const name = () => shotTrack().querySelector(`.${tracks.partName}`)?.textContent;
    expect(name()).toBe("前奏");
    expect(within(shotTrack()).getByLabelText(messages.partSummary)).toHaveTextContent("前奏这一段的画面");
    await showPart("副歌");
    await waitFor(() => expect(name()).toBe("副歌"));
    expect(within(shotTrack()).getByLabelText(messages.partSummary)).toHaveTextContent("副歌这一段的画面");
    // No music row, in the track or of its own.
    expect(screen.queryByText("音乐")).toBeNull();
    await userEvent.click(card(8));
    const heads = shotTrack().querySelectorAll<HTMLElement>("[data-playhead]");
    expect(heads).toHaveLength(1);
    expect(document.querySelectorAll("[data-playhead]")).toHaveLength(2);
  });
});

describe("while the film is being made", () => {
  it("draws the parts from the song, no music and no player", async () => {
    const { project } = fake.create("m", [
      { name: "b.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]);
    // One project only: both would have the day as their name.
    fake.remove(workId);
    fake.options.advanceOnRead = false;
    fake.generate(project.id, "g");
    fake.step(project.id);
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    const parts = await screen.findByRole("region", { name: messages.parts });
    await waitFor(() => expect(within(parts).getAllByRole("button")).toHaveLength(4));
    expect(
      within(parts)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["前奏", "主歌", "副歌", "尾奏"]);
    expect(screen.queryByText("音乐")).toBeNull();
    expect(screen.queryByRole("region", { name: messages.player })).toBeNull();
    expect(document.querySelector("audio")).toBeNull();
    // With no player, the space bar is the focused button's: 返回 goes back.
    act(() => screen.getByRole("button", { name: messages.back }).focus());
    await userEvent.keyboard(" ");
    expect(await screen.findByRole("button", { name: project.name })).toBeInTheDocument();
  });
});

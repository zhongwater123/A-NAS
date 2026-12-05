import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { http, server } from "../../../test/server";
import type { Timeline } from "../../api/client";
import { CutProvider, createCutStore } from "../../app/cutStore";
import { PictureWait, SLOWEST } from "../../app/player";
import { keys } from "../../app/works";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages } from "../../ui/messages";
import { ToastProvider } from "../../ui/Toast";
import { VideoCutPanel } from "../../VideoCutPanel";
import layout from "../layout.module.css";
import { MusicTrack } from "./MusicTrack";
import { ShotTrack } from "./ShotTrack";
import tracks from "./tracks.module.css";

// The player (M6-1), the shot track (M6-2) and the music track (M6-4), on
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

// openFilm opens the film page; wait is how long a shot may show no frame
// before it says it failed (10 seconds on the page, by default far longer
// than a test here).
async function openFilm(wait = 60_000) {
  render(
    <PictureWait.Provider value={wait}>
      <VideoCutPanel poll={30} />
    </PictureWait.Provider>,
  );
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
    // Two pictures: the first shot in front, the next one waiting behind at its in point.
    const [first, second] = pictures();
    expect(front()).toBe(first);
    expect(second.getAttribute("src")).toMatch(/\/proxy$/);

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
    const behind = found(
      pictures().find((picture) => picture !== front()),
      "picture behind",
    );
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
    const first = front();
    const next = found(
      pictures().find((picture) => picture !== first),
      "picture behind",
    );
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
    expect(media.every((element) => element.hasAttribute("src"))).toBe(true);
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
    // No beats in the contract yet (#842): the band has no ticks.
    expect(shotTrack().querySelector("[data-beat]")).toBeNull();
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

  it("draws a tick for each beat once the song has them", () => {
    const client = new QueryClient();
    const timeline = fake.timeline(workId);
    client.setQueryData(keys.timeline(workId), timeline);
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <CutProvider store={createCutStore({ mode: "ready" })}>
            <ShotTrack workId={workId} beats={[0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5]} />
            <MusicTrack workId={workId} making={false} energy={[0.1, 0.8, 0.4]} />
          </CutProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    const ticks = (slot: number) => found(card(slot).parentElement, "column").querySelectorAll("[data-beat]");
    expect(ticks(1)).toHaveLength(4);
    expect(ticks(2)).toHaveLength(4);
    expect((ticks(1)[1] as HTMLElement).style.left).toBe("25%");
    expect(screen.getByRole("region", { name: messages.musicTrack }).querySelector("[data-energy]")).not.toBeNull();
  });
});

describe("the music track (M6-4)", () => {
  it("shows the parts' bounds and the playhead, and no loudness until the contract has it", async () => {
    await openFilm();
    const music = screen.getByRole("region", { name: messages.musicTrack });
    expect(within(music).getByText(messages.musicTrack)).toBeInTheDocument();
    expect(music.querySelectorAll("[data-bound]")).toHaveLength(3);
    expect(music.querySelector("[data-energy]")).toBeNull();
    expect(within(music).queryByRole("button")).toBeNull();
    await userEvent.click(card(2));
    expect(found(music.querySelector<HTMLElement>("[data-playhead]"), "playhead").style.left).toMatch(/^6\.66/);
  });
});

describe("while the film is being made", () => {
  it("draws the music from the song, without a playhead, and no player", async () => {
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
    const music = await screen.findByRole("region", { name: messages.musicTrack });
    await waitFor(() => expect(music.querySelectorAll("[data-bound]")).toHaveLength(3));
    expect(screen.queryByRole("region", { name: messages.player })).toBeNull();
    expect(document.querySelector("audio")).toBeNull();
    // With no player, the space bar is the focused button's: 返回 goes back.
    act(() => screen.getByRole("button", { name: messages.back }).focus());
    await userEvent.keyboard(" ");
    expect(await screen.findByRole("button", { name: project.name })).toBeInTheDocument();
  });
});

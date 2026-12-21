// The film page's preview (M6-1; docs/architecture/venus-cut.md, decision 1).
// Nothing is rendered: the song plays in one <audio>, and its time, less
// where in the song the film starts, is the playhead. The front and next
// pictures take turns. The next waits at its in point, so the turn is made on
// the song's time, without waiting for a seek. The song never waits for a
// picture: a shot whose video has not loaded, or cannot be, shows grey and
// 加载中 while the song goes on.
//
// What plays is each video's preview proxy, made by the server ahead of time,
// which may take minutes after the video is uploaded. Whether it is made is
// the project's video list's (useImported): a shot whose proxy is pending
// shows 加载中 for as long as it takes, and the list is read again as the
// page polls (useInterval: not while the window is minimized) while the shot
// showing or the next one waits, until it is made and loaded again; one that
// could not be made says 这段画面加载失败 at once
// (docs/architecture/venus-preview-proxy.md, decision 7).
//
// The playhead is the page's (useCutStore): the player writes it as the song
// plays, and whatever else writes it (a shot selected, a part clicked, the
// playhead dragged, an edit playing again from its first changed shot) is a
// seek the player follows. Playing or paused is the player's alone; the
// shot track, which may not call it, writes dragging, and the player pauses.
import {
  createContext,
  createRef,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type { ProjectAsset, Shot } from "../api/client";
import { messages } from "../ui/messages";
import { useToast } from "../ui/Toast";
import { type CutState, type CutStore, useCut, useCutStore } from "./cutStore";
import { useImported, useSongStructure, useTimeline } from "./features";
import { projectSongURL, proxyURL } from "./media";
import { useNetwork } from "./network";
import { perPage, releaseMedia } from "./resources";
import { useInterval } from "./works";

// SLOWEST is the slowest a browser plays a video: playbackRate below about
// 1/16 throws NotSupportedError. Below it, seek against the song clock
// rather than playing at the nearest supported rate.
export const SLOWEST = 1 / 16;

// A picture this far from where the song says it should be is put back there.
const DRIFT = 0.3;
// Times closer than this are the same time.
const SAME = 0.001;
const PICTURE_COUNT = 6;
// A frame this close to the time asked for is that time's: a frame shows
// from its own time until the next one's, so the frame for 0.918s of a
// 60fps video is the one at 0.9167s, and at 24fps up to 42ms before.
const FRAME_SLACK = 0.05;
// How long after its seek is done a picture at the time jumped to is taken
// as showing it when the browser tells no frame of it (not called for a
// hidden <video>).
const SETTLE = 100;

// A jump's picture in front, seeking to at: until the browser shows its
// frame there, the frame it has is not the shot's (#952: waiting at its in
// point, it has shown a frame of its shot already).
interface Landing {
  picture: Picture;
  at: number;
  quiet?: boolean; // where a drag was let go: the picture in front stays on screen through the seek
  frame?: number; // the requestVideoFrameCallback asked for
  settle?: ReturnType<typeof setTimeout>; // done seeking at at: SETTLE runs
}

// shotIndexAt is the index of the shot playing t seconds into the film; at
// the film's very end, the last one's, which holds its last frame.
export function shotIndexAt(shots: readonly Shot[], t: number): number {
  const index = shots.findIndex((shot) => t >= shot.start && t < shot.end);
  if (index >= 0) return index;
  const last = shots.length - 1;
  return last >= 0 && t >= shots[last].end - SAME ? last : -1;
}

/** The shot playing t seconds into the film, if any. */
export const shotAt = (shots: readonly Shot[] | undefined, t: number): Shot | undefined =>
  shots?.[shotIndexAt(shots, t)];

/** How fast the preview plays a shot's video: its speed, but no slower than SLOWEST. */
export const rateOf = (shot: Shot) => Math.max(shot.speed, SLOWEST);

/** Where in its video a shot is t seconds into the film, and whether its video has run out and holds. */
export function sourceAt(shot: Shot, t: number): { at: number; held: boolean } {
  const played = Math.max(0, t - shot.start) * shot.speed;
  return played >= shot.to - shot.from ? { at: shot.to, held: true } : { at: shot.from + played, held: false };
}

// A shot as the preview loads it: another video, piece or speed in the same
// slot after an edit is another picture to load.
const keyOf = (shot: Shot) => `${shot.slot}:${shot.assetId}:${shot.from}:${shot.to}:${shot.speed}`;

// Proxy is whether a video's preview proxy is made.
type Proxy = ProjectAsset["proxy"];

export interface PlayerView {
  playing: boolean;
  front: number; // the <video> playing the shot the playhead is in
  visible: number; // the <video> on screen: front, or the one before while front seeks to a jump (hold); -1 under a still
  still: boolean; // a still of the picture before is on screen instead of it, its download let go (holdStill)
  next: number; // the next shot's <video>, or -1 at the end
  picture: boolean; // whether it has a frame to show; without, the shot is grey and says 加载中
  failed: boolean; // no frame for PICTURE_WAIT, or its proxy could not be made: it says 这段画面加载失败, with 重试
  awaiting: boolean; // the shot showing, or the next, waits for its proxy: the video list is read again as the page polls
}

// What the player tells the page about: the song failing to play, and a
// shot's picture failing for the third time or more in this opening.
export type Trouble = "song" | "picture";

// A shot whose picture has failed this many times in this opening also says
// to contact us (M6-1: 连续失败3次起).
const CONTACT_FROM = 3;

// PictureWait is how long a shot in front may show no frame before it says
// it failed: 10 seconds (M6-1), less in tests.
export const PictureWait = createContext(10_000);

interface Film {
  workId: string;
  shots: readonly Shot[];
  duration: number;
  songFrom: number; // seconds into the song the film starts at
}

interface Picture {
  element: HTMLVideoElement;
  used: number;
  proxy?: string; // project's proxy address, independent of the shot and request options
  shot?: string; // the shot it is loaded for (keyOf)
  part?: number;
  failed: boolean; // its video could not be loaded
  retried?: number; // the new address 重试, or its proxy made at last, gave that shot: kept while it stays loaded here
  prefetched: boolean; // its address was asked for as the next shot's, its proxy not known to be made (prefetch=1)
  // Whether it has shown a frame of its shot. A seek within the shot keeps
  // the last frame on screen, so it is not grey again until it is given
  // another shot, though a browser drops readyState below HAVE_CURRENT_DATA
  // the moment currentTime is set (Chromium does, until seeked). Another
  // shot of the same video keeps the address but not the frame: until its
  // seek is done, what shows is the shot before (#919 review).
  framed: boolean;
}

// hasFrame is whether a picture has the frame at its current time loaded.
const hasFrame = (picture: Picture) =>
  !picture.element.seeking && picture.element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;

// loadedWell is whether a picture's video came: it has shown a frame and
// has not failed. The video list may have said its proxy was not made long
// after it was; a picture that loaded all the same is not loaded again.
const loadedWell = (picture: Picture) => !picture.failed && (picture.framed || hasFrame(picture));

const halt = (element: HTMLMediaElement) => {
  if (!element.paused) element.pause();
};

// begin asks an element to play; a refusal is told to refused. jsdom's
// play() answers nothing, a browser's a promise.
const begin = (element: HTMLMediaElement, refused: (error: unknown) => void = () => undefined) => {
  void Promise.resolve(element.play()).catch(refused);
};

// afterPaint runs once the page has drawn what it shows now: the frame
// after the next.
const afterPaint = (run: () => void) => requestAnimationFrame(() => requestAnimationFrame(run));

// An AbortError is a play() cut short by a pause or a new source, not a failure.
const aborted = (error: unknown) => error instanceof DOMException && error.name === "AbortError";

export class FilmPlayer {
  private view: PlayerView = {
    playing: false,
    front: 0,
    visible: 0,
    still: false,
    next: -1,
    picture: false,
    failed: false,
    awaiting: false,
  };
  private readonly listeners = new Set<() => void>();
  private readonly troubles = new Set<(trouble: Trouble) => void>();
  // A shot in front with no frame: which shot is waited for, and since when.
  private waitingFor: string | undefined;
  private waitTimer: ReturnType<typeof setTimeout> | undefined;
  private wait = 10_000;
  private failedShot: string | undefined; // the shot in front said to have failed
  private frontShows = false; // whether the picture in front has a frame of its shot (lookAgain)
  // The jump the picture in front seeks to, and the picture kept on screen
  // meanwhile: what is told for an earlier jump is not this one's.
  private landing: Landing | undefined;
  private held: Picture | undefined;
  private stillCanvas: HTMLCanvasElement | null = null;
  private layLater: (() => void) | undefined; // the next shot's, in the picture held: laid once it is revealed
  private laid = 0; // each shot laid in front: a next shot's picture laid late is laid only for the last
  private readonly failures = new Map<string, number>(); // by shot, in this opening; a frame clears it
  private reloads = 0; // makes each 重试's address new
  private refreshes = 0; // the 刷新 last followed (useCutStore's reloads): each makes every address new
  private offline = false; // the network is down: a picture failing is the top bar's to say
  private audio: HTMLAudioElement | null = null;
  private pictures: Picture[] = [];
  private next: Picture | undefined;
  private pictureUse = 0;
  private film: Film | null = null;
  private showing: string | undefined; // the shot the front picture shows (keyOf)
  private shown = -1; // its index in the film
  private proxies = new Map<string, Proxy>(); // by video, as the video list last said
  private written = 0; // the playhead as the player last wrote or followed it
  private part: number | undefined; // the part the playhead was last in
  private dragging = false; // whether the member was dragging the playhead
  private dragMoves = 0; // the playheads written in this drag: the press's, then each move's
  private frame = 0;
  private attempt = 0; // a play refused late does not pause a later play
  private buffering = false; // playing, the song is out of data: the pictures wait for it

  constructor(private readonly store: CutStore) {}

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getView = () => this.view;

  /**
   * Told each time the song fails to load or play (the play pressed, or the
   * song erring, paused or playing), and each time a shot's picture fails
   * for the third time or more in this opening.
   */
  readonly onTrouble = (listener: (trouble: Trouble) => void) => {
    this.troubles.add(listener);
    return () => {
      this.troubles.delete(listener);
    };
  };

  private tell(trouble: Trouble) {
    for (const listener of this.troubles) listener(trouble);
  }

  // songFailed pauses, and tells it.
  private songFailed() {
    this.pause(false);
    this.tell("song");
  }

  /** How long a shot in front may show no frame before it says it failed. */
  setWait(ms: number) {
    this.wait = ms;
  }

  /**
   * Whether the network is down, or in doubt. While it is, a shot with no
   * frame says 加载中 and no more: the top bar says the network is down. A
   * failure said of the shot in front just before is taken back, its count
   * with it: it was the network's (PRD M6-1: down is 网络中断, not a shot
   * that failed). Back up, the shot in front is waited for again from now.
   */
  setOffline(offline: boolean) {
    if (this.offline === offline) return;
    this.offline = offline;
    const shot = this.failedShot;
    if (offline && shot !== undefined) {
      const times = (this.failures.get(shot) ?? 1) - 1;
      if (times > 0) this.failures.set(shot, times);
      else this.failures.delete(shot);
      this.failedShot = undefined;
    }
    this.lookAgain();
  }

  // load() resets media time. Restore both the playhead and the excerpt offset.
  readonly retryAudio = () => {
    if (!this.audio || !this.film) return;
    const at = this.store.get().playhead;
    this.audio.load();
    this.seek(at);
  };

  readonly retryPicture = () => {
    const film = this.film;
    const shot = film ? film.shots[shotIndexAt(film.shots, this.written)] : undefined;
    const picture = this.pictures[this.view.front];
    if (!shot || !picture || keyOf(shot) !== this.failedShot) return;
    this.failedShot = undefined;
    this.waitingFor = undefined;
    this.load(picture, shot, { again: true });
    this.place(picture, shot, this.written, true);
    this.lookAgain();
  };

  // reloadAll is 刷新's part (M6-5): the film stops, every shot's picture is
  // loaded again from a new address, as each will be from now on, and the
  // failures counted so far start again.
  private reloadAll() {
    this.pause(false);
    this.failures.clear();
    this.failedShot = undefined;
    this.stopWaiting();
    for (const picture of this.pictures) {
      this.unload(picture);
    }
    this.reveal();
    this.showing = undefined;
    this.show(this.written, true);
  }

  private setView(change: Partial<PlayerView>) {
    const keys = Object.keys(change) as (keyof PlayerView)[];
    if (keys.every((key) => this.view[key] === change[key])) return;
    this.view = { ...this.view, ...change };
    for (const listener of this.listeners) listener();
  }

  /** Gives the player the canvas a still of the picture on screen is drawn in (holdStill). */
  attachStill(canvas: HTMLCanvasElement): () => void {
    this.stillCanvas = canvas;
    return () => {
      this.stillCanvas = null;
    };
  }

  /** Gives the player its song and pictures; it answers how to take them back, let go. */
  attach(audio: HTMLAudioElement, ...videos: HTMLVideoElement[]): () => void {
    this.audio = audio;
    this.pictures = videos.map((element) => ({ element, used: 0, failed: false, framed: false, prefetched: false }));
    const off: (() => void)[] = [];
    const on = (target: EventTarget, type: string, listener: () => void) => {
      target.addEventListener(type, listener);
      off.push(() => target.removeEventListener(type, listener));
    };
    on(audio, "timeupdate", () => this.tick());
    on(audio, "ended", () => this.finish());
    // A song that cannot be loaded, or breaks off as it plays, is told now,
    // paused or not (PRD A.3: 配乐加载或播放失败); play pressed on it later
    // is refused and told again.
    on(audio, "error", () => this.songFailed());
    // The song is the clock, and others may stop or start it: a media key,
    // the system's media controls, a headset's button. Paused or played
    // from outside, the film follows; the player's own pause and play have
    // already set playing by the time these come.
    on(audio, "pause", () => {
      if (this.view.playing) this.pause();
    });
    on(audio, "play", () => {
      if (this.view.playing) return;
      if (this.film) this.play();
      else halt(audio);
    });
    // Out of data (a seek, the first play before it has loaded): the
    // pictures wait with it, and go on from where it is once it plays again.
    on(audio, "waiting", () => {
      if (!this.view.playing) return;
      this.buffering = true;
      for (const picture of this.pictures) halt(picture.element);
    });
    on(audio, "playing", () => {
      if (!this.buffering) return;
      this.buffering = false;
      this.tick();
    });
    for (const picture of this.pictures) {
      on(picture.element, "error", () => {
        picture.failed = true;
        this.lookAgain();
        this.preparePart();
      });
      on(picture.element, "emptied", () => {
        picture.framed = false;
        this.lookAgain();
      });
      for (const type of ["loadeddata", "canplay", "seeked", "waiting", "playing", "suspend"]) {
        on(picture.element, type, () => {
          if (hasFrame(picture)) picture.framed = true;
          this.lookAgain();
          this.preparePart();
        });
      }
    }
    off.push(this.store.subscribe(() => this.follow()));
    this.written = this.store.get().playhead;
    this.dragging = this.store.get().dragging;
    this.refreshes = this.store.get().reloads;
    return () => {
      this.pause(false);
      for (const undo of off) undo();
      releaseMedia(audio);
      for (const picture of this.pictures) this.unload(picture);
      this.audio = null;
      this.pictures = [];
      this.next = undefined;
      this.film = null;
      this.showing = undefined;
      this.part = undefined;
      this.stopWaiting();
      this.failedShot = undefined;
      this.frontShows = false;
      this.setView({ front: 0, visible: 0, still: false, next: -1, picture: false, failed: false, awaiting: false });
    };
  }

  /** The film to play: on every new timeline, what shows is laid again where the playhead is. */
  setFilm(film: Film) {
    const audio = this.audio;
    if (!audio) return;
    const song = projectSongURL(film.workId);
    if (audio.getAttribute("src") !== song) audio.src = song;
    const before = this.film;
    this.film = film;
    this.showing = undefined;
    // A new song, or the film starting elsewhere in it, moves the song too.
    if (before && before.workId !== film.workId) {
      for (const picture of this.pictures) this.unload(picture);
      this.next = undefined;
    }
    if (!before || before.workId !== film.workId || before.songFrom !== film.songFrom) {
      this.seek(this.store.get().playhead);
    } else {
      this.show(this.written, true);
    }
  }

  /**
   * Whether each video's proxy is made, as the video list says. A picture
   * loaded for a video whose proxy was pending and now is made is loaded
   * again, from a new address: the browser was told 409 for it, and asks
   * nothing more by itself. One that loaded all the same (the list said
   * pending after it was made) is left playing. One that could not be made,
   * in front, fails now.
   */
  setProxies(assets: readonly ProjectAsset[]) {
    const before = this.proxies;
    this.proxies = new Map(assets.map((asset) => [asset.assetId, asset.proxy]));
    const film = this.film;
    this.pictures.forEach((picture, index) => {
      if (index !== this.view.front && picture !== this.next) return;
      const shot = film?.shots.find((s) => keyOf(s) === picture.shot);
      if (!shot || before.get(shot.assetId) !== "pending" || this.proxyOf(shot) !== "ready") return;
      if (loadedWell(picture)) return;
      // Made, it is asked for as any shot is: no prefetch.
      this.load(picture, shot, { again: true });
      if (index === this.view.front && picture.shot === this.showing) this.place(picture, shot, this.written, true);
    });
    this.lookAgain();
    this.preparePart();
  }

  // proxyOf is whether a shot's proxy is made. A video the list does not
  // have, as before it is read, is taken as made: asked for, it shows, or
  // says it failed after the wait.
  private proxyOf(shot: Shot | undefined): Proxy {
    return (shot && this.proxies.get(shot.assetId)) ?? "ready";
  }

  readonly play = () => {
    const film = this.film;
    const audio = this.audio;
    if (!film || !audio || this.view.playing) return;
    for (const picture of this.pictures) {
      if (
        picture !== this.pictures[this.view.front] &&
        picture !== this.next &&
        picture !== this.held &&
        this.loading(picture)
      ) {
        this.unload(picture);
      }
    }
    // Played to the end, it stays on the last frame; played again from
    // there, it starts from the beginning (the product manager's decision
    // of 12-04).
    if (this.written >= film.duration - SAME) this.seek(0, false);
    const attempt = ++this.attempt;
    this.setView({ playing: true });
    begin(audio, (error) => {
      if (attempt !== this.attempt) return;
      if (aborted(error)) this.pause(false);
      else this.songFailed();
    });
    // A picture paused where the song is plays on from there: a seek would
    // throw away the frame it shows (#846 review).
    this.show(this.written, !this.inPlace(this.written));
    const loop = () => {
      this.tick();
      if (this.view.playing) this.frame = requestAnimationFrame(loop);
    };
    this.frame = requestAnimationFrame(loop);
  };

  readonly pause = (prepare = true) => {
    this.attempt++;
    this.buffering = false;
    cancelAnimationFrame(this.frame);
    const audio = this.audio;
    const film = this.film;
    const played = this.view.playing;
    this.setView({ playing: false });
    if (audio) halt(audio);
    for (const picture of this.pictures) halt(picture.element);
    // Where the song got to since the last frame.
    if (played && audio && film) {
      this.write(Math.min(Math.max(audio.currentTime - film.songFrom, 0), film.duration));
      // A jump made playing whose picture has not landed: its target is
      // where the song stopped, a frame with the song no longer the one.
      if (this.landing && !this.dragging) this.show(this.written, true, false);
      // The song can cross a part boundary before the picture updates.
      if (prepare && film.shots[this.shown]?.part === this.part) this.preparePart();
    }
  };

  readonly toggle = () => (this.view.playing ? this.pause() : this.play());

  // follow takes a playhead someone else wrote as a seek, and pauses when
  // the member starts dragging the playhead.
  private follow() {
    const { dragging, reloads } = this.store.get();
    const started = dragging && !this.dragging;
    const ended = !dragging && this.dragging;
    this.dragging = dragging;
    if (started) {
      this.dragMoves = 0;
      this.pause();
    }
    if (reloads !== this.refreshes) {
      this.refreshes = reloads;
      this.reloadAll();
    }
    const t = this.store.get().playhead;
    if (Math.abs(t - this.written) > SAME) {
      if (dragging) this.dragMoves++;
      this.seek(t);
    } else if (ended) this.preparePart();
    if (ended) this.dragEnded();
  }

  private seek(t: number, prepare = true) {
    this.written = t;
    const film = this.film;
    const audio = this.audio;
    if (!film || !audio) return;
    const at = Math.min(Math.max(t, 0), film.duration);
    audio.currentTime = film.songFrom + at;
    this.write(at);
    this.show(at, true, prepare);
  }

  // tick follows the song while it plays.
  private tick() {
    const film = this.film;
    const audio = this.audio;
    if (!film || !audio || !this.view.playing) return;
    const t = audio.currentTime - film.songFrom;
    if (t >= film.duration - SAME) {
      this.finish();
      return;
    }
    this.write(Math.max(t, 0));
    this.show(Math.max(t, 0), false);
  }

  // finish stops at the end of the film, on its last frame.
  private finish() {
    const film = this.film;
    if (!film) return;
    this.attempt++;
    this.buffering = false;
    cancelAnimationFrame(this.frame);
    if (this.audio) halt(this.audio);
    this.setView({ playing: false });
    this.write(film.duration);
    this.show(film.duration, true);
  }

  // write writes the playhead, and the part it is in, in one change: written
  // apart, the part's change would reach follow with the playhead not yet
  // written, and it would seek the song back to it.
  private write(t: number) {
    this.written = t;
    this.store.set({ playhead: t, ...this.turnTo(t) });
  }

  // turnTo is the change that shows the playhead's part on the shot track
  // once the playhead crosses into it; the selection and the inspector stay
  // as they are.
  private turnTo(t: number): Partial<CutState> {
    const part = shotAt(this.film?.shots, t)?.part;
    if (part === undefined || part === this.part) return {};
    this.part = part;
    return this.store.get().activePart === part ? {} : { activePart: part };
  }

  // show puts the shot playing at t in front, with the next one waiting
  // behind. A new shot, or a jump, lays both again; within a shot it only
  // keeps the picture with the song. Played into the next shot, the picture
  // turned to front is the one waiting at its in point: it plays from there,
  // and is put where the song is only if that is more than DRIFT away, so
  // the frame it has ready is not thrown away by a seek.
  //
  // A jump to another picture is not shown until the new one has the frame
  // jumped to (land), and the one on screen stays there meanwhile (hold): a
  // picture waiting at its shot's in point would otherwise show that frame
  // first, then the one clicked (#952: a click in a card lands mid-shot
  // since 8b1d98182).
  private show(t: number, jump: boolean, prepare = true) {
    const film = this.film;
    if (!film || this.pictures.length < 2) return;
    const index = shotIndexAt(film.shots, t);
    const shot = film.shots[index];
    if (!shot) return;
    const key = keyOf(shot);
    let front = this.view.front;
    let exact = jump;
    let turnedAt: number | undefined; // where in its video the shot laid again in front is
    let keep: Picture | undefined; // the picture to hold on screen meanwhile, on a jump
    let layBehind: (() => void) | undefined; // readies the next shot's picture
    const onScreen = this.pictures[this.view.visible];
    const before = this.pictures[front];
    // Dragged, the picture follows the playhead at once (#1271 review):
    // held, it would wait for each place dragged past, and show none. The
    // press that starts a drag is a click till the playhead moves on: it
    // jumps as one, keeping the picture on screen (#1271 review).
    const following = this.dragging && this.dragMoves > 1;
    if (key !== this.showing) {
      // Another shot in front: it is waited for afresh, and a failure said
      // of the last one goes with it.
      this.failedShot = undefined;
      this.stopWaiting();
    }
    if (jump || key !== this.showing) {
      const previous = this.pictures[front];
      const next = film.shots[index + 1];
      const at = sourceAt(shot, t).at;
      const prepared = this.next;
      const usePrepared =
        prepared?.shot === key &&
        !prepared.failed &&
        hasFrame(prepared) &&
        Math.abs(prepared.element.currentTime - at) <= (jump ? SAME : DRIFT);
      const turned = usePrepared ? prepared : this.pictureFor(film.workId, shot, at, previous);
      front = this.pictures.indexOf(turned);
      turnedAt = at;
      if (jump && !following && onScreen && onScreen !== turned && this.canHold(onScreen)) keep = onScreen;
      const retry = turned !== previous && turned.failed && this.proxyOf(shot) === "ready";
      if (turned.shot !== key || retry || (turned !== previous && turned !== this.next)) {
        this.load(turned, shot, { at, again: retry });
        exact = true;
      }
      // Turned to front, a shot whose proxy is not made yet is asked for
      // again, as the one watched: asked for as the next, the server let
      // the shot watched before go first. One whose video came all the same
      // plays on from what it has.
      if (turned.prefetched && this.proxyOf(shot) === "pending" && !loadedWell(turned)) {
        this.load(turned, shot, { again: true, at });
        exact = true;
      }
      turned.used = ++this.pictureUse;
      this.showing = key;
      this.shown = index;
      this.layLater = undefined;
      const behind = next && this.pictureFor(film.workId, next, next.from, prepared, turned);
      this.next = behind;
      for (const picture of this.pictures) {
        if (picture === turned) continue;
        halt(picture.element);
        if (picture === behind || picture === keep || picture.proxy === undefined) continue;
        // Leave at most the previous foreground transfer in flight while
        // paused so a quick return to it keeps the already decoded frame.
        const returning = !this.view.playing && picture === previous && hasFrame(picture);
        if (!loadedWell(picture) || (this.loading(picture) && !returning)) {
          this.unload(picture);
        }
      }
      if (behind && next) {
        // Retry an idle prefetch once when it takes the next slot. Later
        // seeks within the current shot keep that request.
        const retryBehind = behind !== prepared && behind.failed && this.proxyOf(next) === "ready";
        behind.used = ++this.pictureUse;
        const laying = ++this.laid;
        layBehind = () => {
          if (laying !== this.laid || this.next !== behind || this.pictures[this.view.visible] === behind) return;
          this.load(behind, next, { next: true, again: retryBehind });
        };
        // The picture on screen may be the one the next shot is best laid
        // in (A, B, A: its video is here). Laid at once, it would show the
        // next shot's in point before the page draws the change of picture:
        // a <video>'s frame goes to the screen as soon as it is decoded.
        if (behind !== onScreen) layBehind();
      }
      this.setView({ front, next: behind ? this.pictures.indexOf(behind) : -1 });
    }
    const shown = this.pictures[front];
    this.place(shown, shot, t, exact);
    if (turnedAt !== undefined) {
      // The next shot laid in the picture on screen waits till that is off it.
      if (layBehind && this.next === onScreen) this.layLater = layBehind;
      // Another picture, or the one an earlier jump still seeks: the frame
      // it has is not the one jumped to. Within the picture on screen (the
      // shot in front, or the one held, clicked again), the frame shown
      // stays through the seek, as it does without a jump.
      const seeking = this.landing?.picture === shown;
      // Clicked again in the picture a drag was let go on, still seeking
      // there: it stays on screen, as within a shot (#1271 review).
      const quiet = seeking && !!this.landing?.quiet;
      this.dropLanding();
      const elsewhere = seeking || (shown !== before && shown !== onScreen);
      if (jump && !following && elsewhere && !this.framedAt(shown, turnedAt)) {
        this.land(shown, turnedAt, keep, quiet);
      } else {
        this.reveal();
      }
    }
    this.lookAgain();
    if (prepare) this.preparePart();
  }

  // canHold is whether a picture shows a frame that may stay on screen
  // through a jump: loaded, not failed, nor seeking a jump itself.
  private canHold(picture: Picture) {
    return picture.proxy !== undefined && !picture.failed && picture.framed && picture !== this.landing?.picture;
  }

  // framedAt is whether a picture has the frame at a time in its video loaded.
  private framedAt(picture: Picture, at: number) {
    return hasFrame(picture) && Math.abs(picture.element.currentTime - at) <= FRAME_SLACK;
  }

  // land waits for the picture in front to show the frame at at, keeping
  // keep on screen meanwhile, if there is one: until the browser shows that
  // frame (requestVideoFrameCallback, asked for as the seek starts: asked
  // once it is done, the frame may have gone by), or SETTLE after the seek
  // is done there (settle). Till then the shot has no frame: it is waited
  // for, and fails after the wait, as any shot (lookAgain, waited). A frame
  // told late, the request let through at last, still shows it.
  private land(front: Picture, at: number, keep: Picture | undefined, quiet = false) {
    const landing: Landing = { picture: front, at, quiet };
    this.landing = landing;
    if (keep && !this.holdStill(keep)) {
      this.held = keep;
      this.setView({ visible: this.pictures.indexOf(keep) });
    } else if (!keep && !this.view.still) {
      this.reveal();
    }
    const element = front.element;
    if (!("requestVideoFrameCallback" in element)) return;
    const shown: VideoFrameRequestCallback = (_, frame) => {
      if (this.landing !== landing) return;
      // The first frame told may be the one it had before the seek.
      if (!this.onTarget(frame.mediaTime)) {
        landing.frame = element.requestVideoFrameCallback(shown);
        return;
      }
      front.framed = true;
      this.landed();
    };
    landing.frame = element.requestVideoFrameCallback(shown);
  }

  // onTarget is whether the frame at time in the video in front is the one
  // its jump seeks to: within a frame of it, or, once its seek is done and
  // while the film plays, past it and with the song (within DRIFT of where
  // the song has the shot now, as place keeps it), however late this is
  // asked: the picture went on from there with the song. One told while it
  // seeks may be the frame it had before.
  private onTarget(time: number) {
    const landing = this.landing;
    if (!landing) return false;
    if (Math.abs(time - landing.at) <= FRAME_SLACK) return true;
    const shot = this.film?.shots[this.shown];
    if (!this.view.playing || landing.picture.element.seeking || !shot || time <= landing.at) return false;
    return Math.abs(time - sourceAt(shot, this.written).at) <= DRIFT;
  }

  // settle ends a jump whose picture is done seeking where it was sent: at
  // once where the browser tells no frames, else SETTLE later if none was
  // told by then.
  private settle() {
    const landing = this.landing;
    const element = landing?.picture.element;
    if (!landing || !element || landing.settle !== undefined) return;
    if (!hasFrame(landing.picture) || !this.onTarget(element.currentTime)) return;
    if (!("requestVideoFrameCallback" in element)) return this.dropLanding();
    landing.settle = setTimeout(() => {
      landing.settle = undefined;
      if (this.landing !== landing || !hasFrame(landing.picture) || !this.onTarget(element.currentTime)) return;
      this.landed();
    }, SETTLE);
  }

  private landed() {
    this.dropLanding();
    this.lookAgain();
  }

  private dropLanding() {
    const landing = this.landing;
    if (!landing) return;
    this.landing = undefined;
    clearTimeout(landing.settle);
    if (landing.frame !== undefined) landing.picture.element.cancelVideoFrameCallback?.(landing.frame);
  }

  // holdStill holds a still of keep in its place, drawn on the still
  // canvas, when the film plays and keep's video is still loading with no
  // other use (#1271 review): its download is let go once the still is on
  // screen, and the shot jumped to has the network to itself. Paused, a
  // picture loading keeps its transfer, for a quick return to it.
  private holdStill(keep: Picture) {
    const canvas = this.stillCanvas;
    const video = keep.element;
    if (
      !canvas ||
      !this.view.playing ||
      keep === this.next ||
      !this.loading(keep) ||
      !hasFrame(keep) ||
      !video.videoWidth ||
      !video.videoHeight
    ) {
      return false;
    }
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) return false;
    // As large as it shows, at most the video's own size.
    const scale = Math.min(
      1,
      Math.max(
        (canvas.clientWidth * devicePixelRatio) / video.videoWidth,
        (canvas.clientHeight * devicePixelRatio) / video.videoHeight,
      ) || 1,
    );
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    try {
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
    } catch {
      return false;
    }
    this.setView({ visible: -1, still: true });
    this.letGo(keep);
    return true;
  }

  // letGo unloads a picture a jump kept on screen once the page has drawn
  // it gone, if the film plays and its video still loads for nothing else:
  // it would take the network from the shot playing (#1271 review). Paused,
  // a quick return to it keeps its frame (show).
  private letGo(picture: Picture) {
    if (!this.view.playing || !this.loading(picture)) return;
    const { proxy, shot } = picture;
    afterPaint(() => {
      if (!this.view.playing || picture.proxy !== proxy || picture.shot !== shot || !this.loading(picture)) return;
      const inUse =
        picture === this.pictures[this.view.front] ||
        picture === this.pictures[this.view.visible] ||
        picture === this.next ||
        picture === this.held ||
        picture === this.landing?.picture;
      if (!inUse) this.unload(picture);
    });
  }

  // reveal puts the picture in front on screen, ending a hold.
  private reveal() {
    this.unhold();
    this.setView({ visible: this.view.front, still: false });
  }

  // unhold ends a hold: the picture in front goes on screen in the same
  // change of view. The next shot's picture, if it is the one held, is laid
  // once the page has drawn that change.
  private unhold() {
    const held = this.held;
    this.held = undefined;
    // A still let go keeps no bitmap of a whole frame.
    if (this.view.still && this.stillCanvas) {
      this.stillCanvas.width = 0;
      this.stillCanvas.height = 0;
    }
    const lay = this.layLater;
    this.layLater = undefined;
    if (lay) afterPaint(lay);
    if (held) this.letGo(held);
  }

  // dragEnded waits for where a drag was let go as for a click's jump, the
  // picture in front staying on screen meanwhile: it sought on through the
  // drag, and its frame there may not have come, nor ever come.
  private dragEnded() {
    const film = this.film;
    const picture = this.pictures[this.view.front];
    const shot = film?.shots[this.shown];
    if (!picture || !shot || this.landing || picture.proxy === undefined) return;
    const at = sourceAt(shot, this.written).at;
    if (this.framedAt(picture, at)) return;
    this.land(picture, at, undefined, true);
    this.lookAgain();
  }

  private loading(picture: Picture) {
    return picture.proxy !== undefined && picture.element.networkState === HTMLMediaElement.NETWORK_LOADING;
  }

  // While paused, the visible part is where the next click can land. Prepare
  // one ready proxy at a time once the active requests no longer need the network.
  private preparePart() {
    const film = this.film;
    const part = film?.shots[this.shown]?.part;
    const front = this.pictures[this.view.front];
    if (!film || part === undefined || !front || this.view.playing || this.offline || this.dragging) return;
    const nextNeedsFrame =
      this.next && !this.next.failed && this.proxyOf(film.shots[this.shown + 1]) === "ready" && !hasFrame(this.next);
    if (!hasFrame(front) || nextNeedsFrame || this.pictures.some((picture) => this.loading(picture))) {
      return;
    }
    const shot = film.shots.find(
      (shot) =>
        shot.part === part &&
        this.proxies.get(shot.assetId) === "ready" &&
        !this.pictures.some((picture) => picture.proxy === proxyURL(film.workId, shot.assetId)),
    );
    if (!shot) return;
    const spare =
      this.pictures.find((picture) => picture.proxy === undefined) ??
      this.pictures
        .filter(
          (picture) => picture !== front && picture !== this.next && picture !== this.held && picture.part !== part,
        )
        .sort((a, b) => a.used - b.used)[0];
    if (!spare) return;
    this.load(spare, shot);
    spare.used = ++this.pictureUse;
  }

  private pictureFor(workId: string, shot: Shot, at: number, preferred?: Picture, excluded?: Picture): Picture {
    const available = this.pictures.filter((picture) => picture !== excluded);
    const key = keyOf(shot);
    const proxy = proxyURL(workId, shot.assetId);
    if (preferred && preferred !== excluded && preferred.shot === key) return preferred;
    const matching = available.filter((picture) => picture.proxy === proxy);
    const ready = matching.filter((picture) => loadedWell(picture));
    return (
      ready.find((picture) => hasFrame(picture) && Math.abs(picture.element.currentTime - at) <= SAME) ??
      matching.find((picture) => picture.shot === key) ??
      ready[0] ??
      available.find((picture) => picture.proxy === undefined || picture.failed) ??
      available.reduce((oldest, picture) => (picture.used < oldest.used ? picture : oldest))
    );
  }

  private unload(picture: Picture) {
    if (picture === this.held) {
      this.layLater = undefined;
      this.reveal();
    }
    if (picture === this.landing?.picture) this.dropLanding();
    picture.proxy = undefined;
    picture.shot = undefined;
    picture.part = undefined;
    picture.failed = false;
    picture.framed = false;
    picture.prefetched = false;
    picture.retried = undefined;
    releaseMedia(picture.element);
  }

  // load readies a picture for a shot, waiting at its in point. Again (重试,
  // or its proxy made at last), its address takes a new query, so the
  // browser loads it anew. The next shot's is asked for as a prefetch while
  // its proxy is not known to be made; made, it takes the address the shot
  // watched would, and the browser keeps one copy of the video.
  private load(picture: Picture, shot: Shot, { again = false, next = false, at = shot.from } = {}) {
    const film = this.film;
    if (!film) return;
    const element = picture.element;
    const key = keyOf(shot);
    // The same shot laid again (a jump, play, the timeline read again) keeps
    // its address, as prefetch or not and with the number 重试 gave it:
    // another would cut the load short.
    const same = picture.shot === key;
    const proxy = proxyURL(film.workId, shot.assetId);
    // A successful request (including one first made as a prefetch) can
    // serve another shot of this proxy without changing src and aborting
    // its range request. A failed/pending prefetch still gets promoted.
    const reuse = !again && picture.proxy === proxy && (same || loadedWell(picture));
    const prefetch = reuse ? picture.prefetched : next && this.proxies.get(shot.assetId) !== "ready";
    if (!reuse) picture.retried = again ? ++this.reloads : undefined;
    // 刷新 makes every other address new (reloadAll forgets the shots laid,
    // and with them any 重试 address).
    const url = proxyURL(
      film.workId,
      shot.assetId,
      picture.retried !== undefined
        ? { prefetch, retry: picture.retried }
        : { prefetch, refresh: this.refreshes > 0 ? this.refreshes : undefined },
    );
    picture.prefetched = prefetch;
    picture.proxy = proxy;
    const moved = element.getAttribute("src") !== url;
    if (moved) {
      picture.failed = false;
      element.src = url;
      // A new address has no frame: it is waited for as any.
      if (picture === this.landing?.picture) this.dropLanding();
    }
    if (moved || picture.shot !== key) picture.framed = false;
    // Waiting for this shot at its in point already (the next shot behind,
    // laid again on a jump within this one), or showing the frame wanted
    // for another shot of the same video at the same time: no seek, which
    // would only drop the frame on screen until seeked.
    const waiting = !moved && Math.abs(element.currentTime - at) <= SAME && (picture.shot === key || hasFrame(picture));
    picture.shot = key;
    picture.part = shot.part;
    element.defaultPlaybackRate = rateOf(shot);
    element.playbackRate = rateOf(shot);
    if (!waiting) element.currentTime = at;
  }

  // inPlace is whether the picture in front is the shot playing at t and
  // within DRIFT of where the song has it: played from there, it needs no seek.
  private inPlace(t: number) {
    const film = this.film;
    const shot = film ? film.shots[shotIndexAt(film.shots, t)] : undefined;
    const picture = this.pictures[this.view.front];
    if (!shot || !picture || picture.shot !== keyOf(shot) || this.showing !== keyOf(shot)) return false;
    return Math.abs(picture.element.currentTime - sourceAt(shot, t).at) <= DRIFT;
  }

  // place keeps the front picture where the song is: at the right frame
  // after a jump, within DRIFT of it while it plays, at the shot's rate,
  // playing while the song plays, and holding its last frame once a shot
  // has reached its last frame.
  private place(picture: Picture, shot: Shot, t: number, jump: boolean) {
    const element = picture.element;
    const { at, held } = sourceAt(shot, t);
    const playing = this.view.playing;
    const delta = Math.abs(element.currentTime - at);
    if (held) {
      halt(element);
      if (delta > SAME) element.currentTime = at;
      return;
    }
    const drifted = element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !element.seeking;
    if ((jump && delta > SAME) || (playing && drifted && delta > DRIFT)) {
      element.currentTime = at;
      // Sent elsewhere, as the song went on: the frame waited for is there.
      if (this.landing?.picture === picture) {
        this.landing.at = at;
        clearTimeout(this.landing.settle);
        this.landing.settle = undefined;
      }
    }
    if (element.playbackRate !== rateOf(shot)) element.playbackRate = rateOf(shot);
    // Below the media element's minimum rate, step through frames against
    // the song clock. A clamped playbackRate would finish too early.
    if (shot.speed < SLOWEST) {
      halt(element);
      if (!element.seeking && delta > SAME) element.currentTime = at;
      return;
    }
    const moving = playing && !this.buffering;
    if (moving && element.paused) begin(element);
    else if (!moving) halt(element);
  }

  // lookAgain says whether the front picture has a frame to show: one loaded
  // now, or the last one shown, which stays on screen through a seek. A
  // frame clears the shot's failures; without one, the shot is waited for
  // from the moment it came to the front, paused or not (the user's
  // decision of 12-04 on PRD M6-1's 10 seconds). A shot whose proxy is not
  // made yet is not: it says 加载中 until it is. One whose proxy could not
  // be made has failed already, and is not counted towards 联系我们: no
  // network or retry is at fault.
  private lookAgain() {
    const picture = this.pictures[this.view.front];
    if (picture && hasFrame(picture)) picture.framed = true;
    this.settle();
    const shows = !!picture && !picture.failed && picture.framed && !this.landing;
    const shot = this.showing;
    const film = this.film;
    const proxy = shot === undefined ? "ready" : this.proxyOf(film?.shots[this.shown]);
    if (shows) {
      this.stopWaiting();
      if (shot) this.failures.delete(shot);
      this.failedShot = undefined;
    } else if (proxy !== "ready") {
      this.stopWaiting();
      this.failedShot = proxy === "failed" ? shot : undefined;
    } else if (shot && shot !== this.waitingFor && shot !== this.failedShot && !this.offline) {
      this.startWaiting(shot);
    }
    // A hold ends once the picture in front shows the frame jumped to, or
    // will not show it soon: failed, waited for in vain, its proxy not made,
    // or the network down (not waited for then: the shot says 加载中 rather
    // than keep another's picture). What is waited for and said to fail is
    // the front's, whatever the screen still shows; it comes on screen in
    // the same change of view as 加载失败, its frame not shown at all.
    this.frontShows = shows;
    const holding = this.held !== undefined || this.view.still;
    const unheld =
      holding &&
      (shows ||
        !picture ||
        picture.failed ||
        proxy !== "ready" ||
        this.offline ||
        (shot !== undefined && shot === this.failedShot));
    if (unheld) this.unhold();
    // Where a drag was let go, the picture in front stays on screen through
    // its seek, as within a shot: 加载中 only if it has no frame at all.
    const quiet = !!this.landing?.quiet && !!picture && picture.framed && !picture.failed && shot !== this.failedShot;
    const awaiting =
      shot !== undefined && (proxy === "pending" || this.proxyOf(film?.shots[this.shown + 1]) === "pending");
    this.setView({
      ...(unheld ? { visible: this.view.front, still: false } : {}),
      picture: shows || (holding && !unheld) || quiet,
      failed: !shows && shot !== undefined && shot === this.failedShot,
      awaiting,
    });
  }

  private startWaiting(shot: string) {
    this.stopWaiting();
    this.waitingFor = shot;
    this.waitTimer = setTimeout(() => this.waited(shot), this.wait);
  }

  private stopWaiting() {
    clearTimeout(this.waitTimer);
    this.waitTimer = undefined;
    this.waitingFor = undefined;
  }

  // waited: the shot in front had no frame for the whole wait. It failed,
  // unless the network is down (the top bar says so; it is waited for again
  // once the network is back) or another shot came in front meanwhile.
  private waited(shot: string) {
    this.waitTimer = undefined;
    this.waitingFor = undefined;
    if (shot !== this.showing || this.frontShows || this.offline) return;
    this.failedShot = shot;
    const times = (this.failures.get(shot) ?? 0) + 1;
    this.failures.set(shot, times);
    this.lookAgain();
    if (times >= CONTACT_FROM) this.tell("picture");
  }
}

// One player a page, made of its shared state.
const players = perPage((store: CutStore) => new FilmPlayer(store));

// startOf is where the shot in slot starts, if the film has one there.
const startOf = (shots: readonly Shot[] | undefined, slot: number | null) => shots?.find((s) => s.slot === slot)?.start;

// usePlayer does not answer the playhead: it moves every frame, and the
// player would redraw with it. What shows it reads useCut((s) => s.playhead),
// and only the tracks' pointer and the time code do. Nor does it answer
// whether the film plays: usePlayerView does, for what shows it.
export function usePlayer(workId: string) {
  const store = useCutStore();
  const player = players(store);
  const shots = useTimeline(workId, false).data?.shots;
  const seekToSlot = (slot: number) => {
    const start = startOf(shots, slot);
    if (start !== undefined) store.set({ playhead: start });
  };
  return {
    seekToSlot,
    play: player.play,
    pause: player.pause,
    toggle: player.toggle,
    retryPicture: player.retryPicture,
    retryAudio: player.retryAudio,
  };
}

/** Whether the film plays, the picture showing, and whether it has a frame. */
export function usePlayerView(): PlayerView {
  const player = players(useCutStore());
  return useSyncExternalStore(player.subscribe, player.getView);
}

/**
 * Mounted once, by the player (M6-1): the song and the two pictures it
 * renders, given to the page's player while it is on the page (页面级, let go
 * when it leaves). The film starts where the song structure says; until that
 * is read, nothing plays.
 */
export function usePlayerMedia(workId: string) {
  const player = players(useCutStore());
  const audio = useRef<HTMLAudioElement>(null);
  const still = useRef<HTMLCanvasElement>(null);
  const [pictures] = useState(() => Array.from({ length: PICTURE_COUNT }, () => createRef<HTMLVideoElement>()));
  const timeline = useTimeline(workId, false).data;
  const song = useSongStructure(workId);
  const toast = useToast();
  const wait = useContext(PictureWait);
  // As every poll of the page, it stops while the window is minimized.
  const interval = useInterval();
  const awaiting = useSyncExternalStore(player.subscribe, () => player.getView().awaiting);
  const assets = useImported(workId, awaiting && interval).data;
  // A shot is not said to fail while the network is down, nor while it is
  // in doubt (one read failed at the network): knowing it is down is slower
  // than the shot's wait.
  const { doubtful } = useNetwork(workId);
  // The first picture does not depend on the waveform. setFilm re-seeks
  // at the current playhead if an older excerpt's offset arrives later.
  const songFrom = song.data?.from ?? 0;
  useEffect(() => player.setWait(wait), [player, wait]);
  useEffect(() => player.setOffline(doubtful), [player, doubtful]);
  useEffect(() => {
    const videos = pictures.flatMap(({ current }) => (current ? [current] : []));
    if (!audio.current || videos.length !== pictures.length) return;
    return player.attach(audio.current, ...videos);
  }, [player, pictures]);
  useEffect(() => (still.current ? player.attachStill(still.current) : undefined), [player]);
  // A song that fails to play pauses, and says so (the user's default of
  // 12-04); a shot's picture failing a third time or more says to contact us (M6-1).
  useEffect(
    () => player.onTrouble((trouble) => toast(trouble === "song" ? messages.songFailed : messages.tooManyRetries)),
    [player, toast],
  );
  useEffect(() => {
    if (!timeline) return;
    player.setFilm({ workId, shots: timeline.shots, duration: timeline.duration, songFrom });
  }, [player, workId, timeline, songFrom]);
  useEffect(() => {
    if (assets) player.setProxies(assets);
  }, [player, assets]);
  return { audio, pictures, still };
}

/** Mounted once by the film page: the playhead goes to a shot when it is selected. */
export function useFollowSelection(workId: string) {
  const store = useCutStore();
  const selected = useCut((state) => state.selectedSlot);
  const shots = useTimeline(workId, false).data?.shots;
  // Only a new selection moves it: an edit changes the shots, and the
  // editor has put the playhead where the film plays again from.
  // A click on the card that put the playhead where it landed keeps it there.
  const follow = useEffectEvent((slot: number | null) => {
    if (store.get().placed) return store.set({ placed: false });
    const start = startOf(shots, slot);
    if (start !== undefined) store.set({ playhead: start });
  });
  useEffect(() => follow(selected), [selected]);
}

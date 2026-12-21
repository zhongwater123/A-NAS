import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { coverURL, streamURL, type Track } from "./api";
import { artistLine, shuffled, unknownAlbum } from "./library";

export type Repeat = "off" | "all" | "one";

interface QueueState {
  // Track IDs in playing order; a track may appear more than once.
  queue: string[];
  index: number;
  queueTraversal?: number;
  // The order before shuffling, restored when shuffle is turned off.
  original?: string[];
  // Map each shuffled occurrence to its position in original, including repeats.
  originalPositions?: number[];
  shuffle: boolean;
  repeat: Repeat;
  volume: number;
  muted: boolean;
}

interface Saved extends QueueState {
  position: number;
}

const initialQueue: QueueState = { queue: [], index: -1, shuffle: false, repeat: "off", volume: 0.8, muted: false };

// A play counts toward the play history after this many seconds of listening.
const countAfterSeconds = 10;

// Time moves several times a second; only the progress bar and lyrics
// subscribe to it, so the rest of the window does not re-render.
export interface PlaybackTime {
  position: number;
  duration: number;
  buffered: number;
}

class TimeStore {
  value: PlaybackTime = { position: 0, duration: 0, buffered: 0 };
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  get = () => this.value;
  set(next: Partial<PlaybackTime>) {
    const value = { ...this.value, ...next };
    if (
      value.position === this.value.position &&
      value.duration === this.value.duration &&
      value.buffered === this.value.buffered
    )
      return;
    this.value = value;
    for (const listener of this.listeners) listener();
  }
}

export interface Player {
  queue: string[];
  index: number;
  current?: Track;
  // Identifies a selected playback occurrence, not its position in the queue.
  playbackSelection: string;
  playing: boolean;
  loading: boolean;
  shuffle: boolean;
  repeat: Repeat;
  volume: number;
  muted: boolean;
  time: TimeStore;
  play: (ids: string[], start?: number) => void;
  playShuffled: (ids: string[]) => void;
  playNext: (ids: string[]) => void;
  enqueue: (ids: string[]) => void;
  toggle: () => void;
  next: () => void;
  previous: () => void;
  seek: (seconds: number) => void;
  jump: (index: number) => void;
  remove: (index: number) => void;
  move: (from: number, to: number, queue: string[], traversal: number) => void;
  queueTraversal: number;
  clearUpcoming: () => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
}

export function usePlaybackTime(player: Pick<Player, "time">): PlaybackTime;
// With select, a component renders again only when what it selects changes,
// not on every tick of the clock.
export function usePlaybackTime<T>(player: Pick<Player, "time">, select: (time: PlaybackTime) => T): T;
export function usePlaybackTime<T>(player: Pick<Player, "time">, select?: (time: PlaybackTime) => T) {
  return useSyncExternalStore(player.time.subscribe, () => (select ? select(player.time.get()) : player.time.get()));
}

interface Options {
  storageKey: string;
  tracks: Map<string, Track>;
  // Whether the library has loaded, so a restored queue can drop tracks
  // that are gone.
  ready: boolean;
  // Keep an admitted stream, but do not start another from a retired catalog.
  admissionBlocked?: boolean;
  onPlayed: (trackId: string) => void;
  onError: (track: Track) => void;
  onStartBlocked?: () => void;
}

function shuffleOrder(ids: string[], first?: number) {
  const rest = shuffled(ids.map((_, index) => index).filter((index) => index !== first));
  const originalPositions = first === undefined ? rest : [first, ...rest];
  return { queue: originalPositions.map((index) => ids[index]), original: ids, originalPositions };
}

function alignedPositions(value: QueueState): number[] | undefined {
  const { original, originalPositions: positions, queue } = value;
  if (
    !Array.isArray(original) ||
    !Array.isArray(positions) ||
    positions.length !== queue.length ||
    original.length !== queue.length ||
    new Set(positions).size !== queue.length ||
    !positions.every(
      (position, index) =>
        Number.isInteger(position) &&
        position >= 0 &&
        position < original.length &&
        original[position] === queue[index],
    )
  )
    return undefined;
  return positions;
}

// Filter the original by occurrence, then compact its indices while keeping
// the selected shuffled order. Old saves keep their existing ID-based fallback.
function retainOccurrences(value: QueueState, kept: number[]) {
  const { original, originalPositions: positions } = value;
  if (!original || !positions) return undefined;
  const retained = kept.map((index) => positions[index]);
  const included = new Set(retained);
  const rank: number[] = [];
  const nextOriginal: string[] = [];
  original.forEach((id, index) => {
    if (!included.has(index)) return;
    rank[index] = nextOriginal.length;
    nextOriginal.push(id);
  });
  return { original: nextOriginal, originalPositions: retained.map((index) => rank[index]) };
}

function load(key: string): Saved | undefined {
  try {
    const value = JSON.parse(window.localStorage.getItem(key) ?? "null") as Saved | null;
    return value && Array.isArray(value.queue)
      ? { ...value, originalPositions: value.shuffle ? alignedPositions(value) : undefined }
      : undefined;
  } catch {
    return undefined;
  }
}

// usePlayer plays the queue through one audio element that lives as long as
// the music window, so playback continues while the window is minimized.
export function usePlayer({
  storageKey,
  tracks,
  ready,
  admissionBlocked = false,
  onPlayed,
  onError,
  onStartBlocked,
}: Options): Player {
  const saved = useMemo(() => load(storageKey), [storageKey]);
  const [state, setQueueState] = useState<QueueState>(() =>
    saved ? { ...initialQueue, ...saved, queue: saved.queue, index: saved.index, queueTraversal: 0 } : initialQueue,
  );
  const [generation, setGeneration] = useState(0);
  const setState = useCallback((update: QueueState | ((value: QueueState) => QueueState)) => {
    setQueueState((value) => {
      const next = typeof update === "function" ? update(value) : update;
      if (next === value) return value;
      const traversal = (value.queueTraversal ?? 0) + Number(next.queue !== value.queue || next.index < value.index);
      return { ...next, queueTraversal: traversal };
    });
  }, []);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const time = useMemo(() => new TimeStore(), []);
  // The audio element is made on first use and lives as long as the music window.
  const audioRef = useRef<HTMLAudioElement>(null);
  const media = useCallback(() => (audioRef.current ??= new Audio()), []);
  // The controls below read the latest queue and library without changing identity.
  const stateRef = useRef(state);
  const generationRef = useRef(generation);
  const tracksRef = useRef(tracks);
  const startBlocked = useRef(onStartBlocked);
  const admissionRef = useRef(admissionBlocked);
  useLayoutEffect(() => {
    stateRef.current = state;
    generationRef.current = generation;
    tracksRef.current = tracks;
    startBlocked.current = onStartBlocked;
    admissionRef.current = admissionBlocked;
  });
  const loaded = useRef<{ generation: number; id: string; failed?: boolean; releasedOnPause?: boolean }>(undefined);
  const wantPlay = useRef(false);
  const savedPosition = saved?.position ?? 0;
  const resumeAt = useRef(Number.isFinite(savedPosition) ? Math.max(0, savedPosition) : 0);
  // Where the current source starts in the track. A decoded track cannot
  // seek, so seeking loads its stream again from a new start.
  const offset = useRef(0);
  const listened = useRef({ seconds: 0, last: 0, counted: false });
  const errors = useRef(0);
  // The wait before an unplayable song is skipped.
  const skip = useRef<number>(undefined);
  const pendingPlay = useRef<Promise<void>>(undefined);
  const cancelPending = useCallback(() => {
    pendingPlay.current = undefined;
    window.clearTimeout(skip.current);
    skip.current = undefined;
  }, []);
  const reportPlayed = useEffectEvent(onPlayed);
  const reportError = useEffectEvent(onError);

  const currentId = state.index >= 0 ? state.queue[state.index] : undefined;
  const current = currentId ? tracks.get(currentId) : undefined;

  // Drop restored tracks that are no longer in the library.
  const pruned = useRef(false);
  useEffect(() => {
    if (!ready || pruned.current) return;
    pruned.current = true;
    const selected = stateRef.current.queue[stateRef.current.index];
    if (selected && !tracks.has(selected)) resumeAt.current = 0;
    setState((value) => {
      const keep = value.queue.map((id, position) => ({ id, position })).filter((item) => tracks.has(item.id));
      if (keep.length === value.queue.length) return value;
      const index = keep.findIndex((item) => item.position >= value.index);
      return {
        ...value,
        queue: keep.map((item) => item.id),
        index: keep.length ? Math.max(0, index) : -1,
        original: value.original?.filter((id) => tracks.has(id)),
        ...retainOccurrences(
          value,
          keep.map((item) => item.position),
        ),
      };
    });
  }, [ready, setState, tracks]);

  const start = useCallback(() => {
    if (admissionRef.current) return;
    wantPlay.current = true;
    const result = media().play();
    pendingPlay.current = result;
    if (result)
      result.catch((error: unknown) => {
        // A pause, another play or a media error may have taken over. For an
        // unsupported source the media error event owns the skip decision.
        if (pendingPlay.current !== result) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (!(error instanceof DOMException && error.name === "NotSupportedError")) wantPlay.current = false;
        setLoading(false);
        setPlaying(false);
        if (error instanceof DOMException && error.name === "NotAllowedError") startBlocked.current?.();
      });
  }, [media]);

  // Load the current track whenever it changes, or when go() chose it again
  // (a new generation), so choosing the playing track restarts it.
  useEffect(() => {
    if (!currentId || !ready || admissionBlocked) return;
    if (loaded.current?.generation === generation && loaded.current.id === currentId) return;
    const track = tracksRef.current.get(currentId);
    if (!track) return;
    loaded.current = { generation, id: currentId };
    const duration = (track.durationMs ?? 0) / 1000;
    // A track that had played to its end starts again from the beginning.
    const resume = duration && resumeAt.current > duration - 2 ? 0 : resumeAt.current;
    const audio = media();
    audio.preload = "metadata";
    if (track.transcode) {
      offset.current = resume;
      resumeAt.current = 0;
      audio.src = streamURL(currentId, resume);
    } else {
      offset.current = 0;
      resumeAt.current = resume;
      audio.src = streamURL(currentId);
    }
    listened.current = { seconds: 0, last: resume, counted: false };
    time.set({ position: resume, duration, buffered: 0 });
    if (wantPlay.current) start();
  }, [admissionBlocked, media, currentId, generation, ready, start, time]);

  useEffect(() => {
    const audio = media();
    audio.volume = state.volume;
    audio.muted = state.muted;
  }, [media, state.volume, state.muted]);

  const positionNow = useCallback(() => {
    const audio = media();
    const released = loaded.current?.releasedOnPause && !audio.getAttribute("src");
    return offset.current + (released ? 0 : audio.currentTime || 0);
  }, [media]);
  const decoding = useCallback(
    () => Boolean(loaded.current && tracksRef.current.get(loaded.current.id)?.transcode),
    [],
  );

  // A loaded decoder seeks by replacing its current source. Once a timed
  // pause has released it, changing the position must not reopen that stream.
  const moveTo = useCallback(
    (seconds: number) => {
      if (admissionRef.current) return;
      const target = Math.max(0, seconds);
      const source = loaded.current;
      // Before a source loads, there is nothing to seek. Preserve its saved position.
      if (!source) return;
      const audio = media();
      if (decoding()) {
        const playing = !audio.paused && wantPlay.current;
        cancelPending();
        offset.current = target;
        if (!source.releasedOnPause || audio.getAttribute("src")) {
          loaded.current = { generation: source.generation, id: source.id };
          audio.src = streamURL(source.id, target);
          if (playing) start();
        }
        time.set({ buffered: target });
      } else {
        resumeAt.current = 0;
        audio.currentTime = target;
      }
      listened.current.last = target;
      time.set({ position: target });
    },
    [media, cancelPending, decoding, start, time],
  );

  // release lets go of a decoded stream, which holds a media worker process
  // while it is open; playing loads it again from the same place.
  const release = useCallback(
    (at: number, timedPause = false) => {
      const source = loaded.current;
      // An ended or failed stream still follows its normal seek/recovery path.
      if (source) source.releasedOnPause = timedPause && !source.failed && !wantPlay.current;
      offset.current = at;
      const audio = media();
      audio.removeAttribute("src");
      audio.load();
      time.set({ position: at, buffered: at });
    },
    [media, time],
  );

  const save = useCallback(() => {
    try {
      const value = stateRef.current;
      const selected = value.queue[value.index];
      const source = loaded.current;
      // A new occurrence can commit before its audio is loaded, even with the same track ID.
      const matches = source?.id === selected && source?.generation === generationRef.current;
      let position = 0;
      if (selected && (!source || matches)) {
        position = resumeAt.current || (source ? positionNow() : 0);
      }
      window.localStorage.setItem(storageKey, JSON.stringify({ ...value, queueTraversal: undefined, position }));
    } catch {
      /* storage is optional */
    }
  }, [positionNow, storageKey]);
  useEffect(() => {
    save();
  }, [state, save]);

  // A page reload can discard React without running its effect cleanup.
  // Do not touch the audio: a page returning from the back/forward cache
  // still owns the same player and must not start a second stream.
  useEffect(() => {
    window.addEventListener("pagehide", save);
    return () => window.removeEventListener("pagehide", save);
  }, [save]);

  const go = useCallback(
    (index: number, play = true) => {
      if (admissionRef.current) return;
      // Any choice of a song stands: the failed one is no longer waiting to be skipped.
      cancelPending();
      loaded.current = undefined;
      wantPlay.current = play;
      resumeAt.current = 0;
      setGeneration((value) => value + 1);
      setState((value) => ({ ...value, index }));
    },
    [cancelPending, setState],
  );

  const next = useCallback(
    (automatic = false) => {
      if (admissionRef.current) return;
      const value = stateRef.current;
      if (!value.queue.length) return;
      if (value.index < value.queue.length - 1) go(value.index + 1);
      else if (value.repeat === "all") go(0);
      else if (automatic) {
        wantPlay.current = false;
        setPlaying(false);
        if (decoding()) release(0);
        else moveTo(0);
      } else go(0, false);
    },
    [decoding, go, moveTo, release],
  );

  const previous = useCallback(() => {
    const value = stateRef.current;
    if (positionNow() > 3 || (value.index <= 0 && value.repeat !== "all")) {
      moveTo(0);
      return;
    }
    go(value.index > 0 ? value.index - 1 : value.queue.length - 1, wantPlay.current || !media().paused);
  }, [media, go, moveTo, positionNow]);

  useEffect(() => {
    const audio = media();
    const onTime = () => {
      const position = positionNow();
      time.set({ position });
      const heard = listened.current;
      const delta = position - heard.last;
      if (delta > 0 && delta < 2) heard.seconds += delta;
      heard.last = position;
      if (!heard.counted && heard.seconds >= countAfterSeconds && loaded.current) {
        heard.counted = true;
        reportPlayed(loaded.current.id);
      }
    };
    // A decoded stream reports only what is left of it; the library knows the
    // whole track's length.
    const onDuration = () => {
      if (!decoding() && Number.isFinite(audio.duration)) time.set({ duration: audio.duration });
    };
    const onMetadata = () => {
      onDuration();
      if (resumeAt.current > 0 && resumeAt.current < audio.duration - 2) audio.currentTime = resumeAt.current;
      resumeAt.current = 0;
    };
    const onProgress = () => {
      if (audio.buffered.length) time.set({ buffered: offset.current + audio.buffered.end(audio.buffered.length - 1) });
    };
    const currentSource = () => {
      const source = loaded.current;
      if (!source || source.failed || !audio.getAttribute("src")) return;
      const selected = audio.currentSrc;
      if (selected && selected !== audio.src) return;
      return source;
    };
    const onPlay = () => {
      if (wantPlay.current && !audio.paused && !audio.error && currentSource()) setPlaying(true);
    };
    const onPause = () => {
      if (!audio.paused) return;
      setPlaying(false);
      save();
    };
    const onWaiting = () => setLoading(true);
    const onPlaying = () => {
      // The play event can precede a decode failure, even on every track.
      if (!wantPlay.current || audio.paused || audio.error || !currentSource()) return;
      errors.current = 0;
      setLoading(false);
      setPlaying(true);
    };
    const onEnded = () => {
      if (!wantPlay.current || !currentSource()) return;
      if (admissionRef.current) {
        wantPlay.current = false;
        setPlaying(false);
        return;
      }
      const heard = listened.current;
      if (!heard.counted && loaded.current) {
        heard.counted = true;
        reportPlayed(loaded.current.id);
      }
      if (stateRef.current.repeat === "one") {
        moveTo(0);
        start();
        return;
      }
      next(true);
    };
    const onError = () => {
      const source = currentSource();
      if (!source) return;
      const track = tracksRef.current.get(source.id);
      if (!track) return;
      source.failed = true;
      cancelPending();
      setLoading(false);
      reportError(track);
      if (!wantPlay.current) return;
      errors.current += 1;
      // Skip an unplayable file, but stop rather than spin through a queue
      // that cannot play at all.
      if (errors.current < 3 && stateRef.current.queue.length > 1) {
        skip.current = window.setTimeout(() => {
          skip.current = undefined;
          if (wantPlay.current && loaded.current === source) next(true);
        }, 1200);
      } else {
        wantPlay.current = false;
        setPlaying(false);
      }
    };
    const events: Array<[string, () => void]> = [
      ["timeupdate", onTime],
      ["durationchange", onDuration],
      ["loadedmetadata", onMetadata],
      ["progress", onProgress],
      ["play", onPlay],
      ["pause", onPause],
      ["waiting", onWaiting],
      ["playing", onPlaying],
      ["canplay", () => setLoading(false)],
      ["ended", onEnded],
      ["error", onError],
    ];
    for (const [name, handler] of events) audio.addEventListener(name, handler);
    return () => {
      for (const [name, handler] of events) audio.removeEventListener(name, handler);
    };
  }, [media, cancelPending, decoding, moveTo, next, positionNow, save, start, time]);

  // Closing the window stops the music.
  useEffect(
    () => () => {
      cancelPending();
      wantPlay.current = false;
      errors.current = 0;
      save();
      // A remount, as StrictMode does in development, loads the track again
      // where it was.
      resumeAt.current = positionNow() || resumeAt.current;
      loaded.current = undefined;
      const audio = media();
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    },
    [media, cancelPending, positionNow, save],
  );

  const pause = useCallback(() => {
    // An error can leave the element paused but still waiting to skip.
    cancelPending();
    wantPlay.current = false;
    const audio = media();
    if (!audio.paused) audio.pause();
    setPlaying(false);
    setLoading(false);
  }, [cancelPending, media]);

  const resume = useCallback(() => {
    if (admissionRef.current || !stateRef.current.queue.length) return;
    // A queue entry the current catalog does not list is not started again.
    const selected = stateRef.current.queue[stateRef.current.index];
    if (!selected || !tracksRef.current.has(selected)) return;
    const audio = media();
    const source = loaded.current;
    const missing = !audio.getAttribute("src");
    if (!source || source.failed || (missing && !decoding())) {
      go(Math.max(0, stateRef.current.index));
      return;
    }
    if (wantPlay.current && !audio.paused) return;
    if (missing) {
      source.releasedOnPause = false;
      audio.src = streamURL(source.id, offset.current);
    }
    start();
  }, [media, decoding, go, start]);

  const toggle = useCallback(() => {
    if (loaded.current?.failed ? playing : !media().paused) pause();
    else resume();
  }, [media, pause, playing, resume]);

  // A decoded track paused for a while gives its worker process back.
  useEffect(() => {
    if (playing || !current?.transcode) return;
    const timer = window.setTimeout(() => {
      const audio = media();
      if (audio.paused && audio.getAttribute("src") && decoding()) release(positionNow(), true);
    }, 30_000);
    return () => window.clearTimeout(timer);
  }, [media, current, decoding, playing, positionNow, release]);

  const seek = useCallback(
    (seconds: number) => {
      if (Number.isFinite(seconds)) moveTo(seconds);
    },
    [moveTo],
  );

  const play = useCallback(
    (ids: string[], startAt = 0) => {
      if (admissionRef.current || !ids.length) return;
      const first = Math.min(Math.max(0, startAt), ids.length - 1);
      setState((value) =>
        value.shuffle
          ? {
              ...value,
              ...shuffleOrder(ids, first),
              index: 0,
            }
          : { ...value, queue: ids, original: undefined, originalPositions: undefined, index: first },
      );
      go(stateRef.current.shuffle ? 0 : first);
    },
    [go, setState],
  );

  const playShuffled = useCallback(
    (ids: string[]) => {
      if (admissionRef.current || !ids.length) return;
      setState((value) => ({ ...value, shuffle: true, ...shuffleOrder(ids), index: 0 }));
      go(0);
    },
    [go, setState],
  );

  const insert = useCallback(
    (ids: string[], after: boolean) => {
      if (admissionRef.current || !ids.length) return;
      const wasEmpty = !stateRef.current.queue.length;
      setState((value) => {
        if (!value.queue.length)
          return {
            ...value,
            queue: ids,
            index: 0,
            original: value.shuffle ? ids : undefined,
            originalPositions: value.shuffle ? ids.map((_, index) => index) : undefined,
          };
        const at = after ? value.index + 1 : value.queue.length;
        const queue = [...value.queue.slice(0, at), ...ids, ...value.queue.slice(at)];
        const original = value.original && [...value.original, ...ids];
        const positions = value.originalPositions;
        const originalSize = value.original?.length;
        const originalPositions =
          positions && originalSize !== undefined
            ? [...positions.slice(0, at), ...ids.map((_, index) => originalSize + index), ...positions.slice(at)]
            : undefined;
        return { ...value, queue, original, originalPositions };
      });
      if (wasEmpty) go(0);
    },
    [go, setState],
  );

  const jump = useCallback((index: number) => go(index), [go]);

  const remove = useCallback(
    (index: number) => {
      if (admissionRef.current) return;
      const value = stateRef.current;
      if (index < 0 || index >= value.queue.length) return;
      const queue = value.queue.filter((_, position) => position !== index);
      const retained = retainOccurrences(
        value,
        value.queue.map((_, position) => position).filter((position) => position !== index),
      );
      const removedId = value.queue[index];
      const originalIndex = value.original?.indexOf(removedId) ?? -1;
      const original =
        value.original && originalIndex >= 0
          ? value.original.filter((_, position) => position !== originalIndex)
          : value.original;
      if (index === value.index) {
        const audio = media();
        if (!queue.length) {
          pause();
          audio.removeAttribute("src");
          loaded.current = undefined;
          setState({ ...value, queue, original, ...retained, index: -1 });
          return;
        }
        setState({ ...value, queue, original, ...retained, index: Math.min(index, queue.length - 1) });
        go(Math.min(index, queue.length - 1), !audio.paused);
        return;
      }
      setState({ ...value, queue, original, ...retained, index: index < value.index ? value.index - 1 : value.index });
    },
    [media, go, pause, setState],
  );

  const move = useCallback(
    (from: number, to: number, queueAtDrag: string[], traversal: number) =>
      setState((value) => {
        if (value.queue !== queueAtDrag || (value.queueTraversal ?? 0) !== traversal) return value;
        // A queued track can start playing while its upcoming row is being dragged.
        if (
          !Number.isSafeInteger(from) ||
          !Number.isSafeInteger(to) ||
          from <= value.index ||
          from >= value.queue.length ||
          to <= value.index
        ) {
          return value;
        }
        const target = Math.min(value.queue.length - 1, to > from ? to - 1 : to);
        if (target === from) return value;
        const queue = [...value.queue];
        const [id] = queue.splice(from, 1);
        queue.splice(target, 0, id);
        // Only upcoming rows move, so the current index stays.
        const originalPositions = value.originalPositions?.slice();
        if (originalPositions) {
          const [position] = originalPositions.splice(from, 1);
          originalPositions.splice(target, 0, position);
        }
        return { ...value, queue, originalPositions };
      }),
    [setState],
  );

  const clearUpcoming = useCallback(() => {
    if (skip.current !== undefined) pause();
    setState((value) => {
      const queue = value.queue.slice(0, value.index + 1);
      const retained = retainOccurrences(
        value,
        queue.map((_, position) => position),
      );
      if (retained) return { ...value, queue, ...retained };
      let original: string[] | undefined;
      if (value.original) {
        // Retain occurrences, not every copy of a song that survived once.
        const kept = new Map<string, number>();
        for (const id of queue) kept.set(id, (kept.get(id) ?? 0) + 1);
        original = value.original.filter((id) => {
          const remaining = kept.get(id) ?? 0;
          if (remaining === 0) return false;
          kept.set(id, remaining - 1);
          return true;
        });
      }
      return { ...value, queue, original };
    });
  }, [pause, setState]);

  const toggleShuffle = useCallback(
    () =>
      setState((value) => {
        const currentTrack = value.queue[value.index];
        if (!value.shuffle) {
          if (!value.queue.length) return { ...value, shuffle: true };
          return {
            ...value,
            shuffle: true,
            ...shuffleOrder(value.queue, currentTrack ? value.index : undefined),
            index: currentTrack ? 0 : value.index,
          };
        }
        const queue = value.original ?? value.queue;
        // Restore the current occurrence when the queue contains repeats.
        let occurrence = 0;
        for (let i = 0; i <= value.index && i < value.queue.length; i++) {
          if (value.queue[i] === currentTrack) occurrence++;
        }
        const index = queue.findIndex((id) => id === currentTrack && --occurrence === 0);
        return {
          ...value,
          shuffle: false,
          original: undefined,
          originalPositions: undefined,
          queue,
          index: value.index < 0 ? -1 : (value.originalPositions?.[value.index] ?? Math.max(0, index)),
        };
      }),
    [setState],
  );

  const cycleRepeat = useCallback(
    () =>
      setState((value) => ({
        ...value,
        repeat: value.repeat === "off" ? "all" : value.repeat === "all" ? "one" : "off",
      })),
    [setState],
  );
  const setVolume = useCallback(
    (volume: number) =>
      setState((value) => ({ ...value, volume: Math.min(1, Math.max(0, volume)), muted: volume <= 0 })),
    [setState],
  );
  const toggleMute = useCallback(
    () =>
      setState((value) => ({
        ...value,
        muted: !value.muted,
        volume: value.muted && value.volume === 0 ? 0.5 : value.volume,
      })),
    [setState],
  );

  // Media keys, headset buttons and the system media panel.
  useEffect(() => {
    const session = navigator.mediaSession;
    if (!session) return;
    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
      ["play", resume],
      ["pause", pause],
      ["nexttrack", () => next()],
      ["previoustrack", () => previous()],
      [
        "seekto",
        (details) => {
          if (details.seekTime !== undefined) seek(details.seekTime);
        },
      ],
    ];
    for (const [action, handler] of handlers) {
      try {
        session.setActionHandler(action, handler);
      } catch {
        /* unsupported action */
      }
    }
    return () => {
      for (const [action] of handlers) {
        try {
          session.setActionHandler(action, null);
        } catch {
          /* unsupported action */
        }
      }
    };
  }, [next, pause, previous, resume, seek]);
  useEffect(() => {
    const session = navigator.mediaSession;
    if (!session || typeof MediaMetadata === "undefined") return;
    session.metadata = current
      ? new MediaMetadata({
          title: current.title,
          artist: artistLine(current),
          album: current.album || unknownAlbum,
          artwork: current.coverId
            ? [{ src: coverURL(current.coverId, "large"), sizes: "720x720", type: "image/jpeg" }]
            : [],
        })
      : null;
  }, [current]);
  useEffect(() => {
    if (navigator.mediaSession)
      navigator.mediaSession.playbackState = playing ? "playing" : current ? "paused" : "none";
  }, [playing, current]);

  return {
    queue: state.queue,
    queueTraversal: state.queueTraversal ?? 0,
    index: state.index,
    current,
    playbackSelection: `${generation}:${currentId ?? ""}`,
    playing,
    loading,
    shuffle: state.shuffle,
    repeat: state.repeat,
    volume: state.volume,
    muted: state.muted,
    time,
    play,
    playShuffled,
    playNext: (ids) => insert(ids, true),
    enqueue: (ids) => insert(ids, false),
    toggle,
    next: () => next(false),
    previous,
    seek,
    jump,
    remove,
    move,
    clearUpcoming,
    setVolume,
    toggleMute,
    toggleShuffle,
    cycleRepeat,
  };
}

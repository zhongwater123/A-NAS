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
  // The order before shuffling, restored when shuffle is turned off.
  original?: string[];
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

interface LoadedSelection {
  generation: number;
  id: string;
  transcode: boolean;
}

// The media handle can outlive a catalogue entry. Publish load changes
// separately from playback time so controls follow the actual selection.
class LoadedSelectionStore {
  private value: LoadedSelection | undefined;
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  get = () => this.value;
  set(value: LoadedSelection | undefined) {
    if (this.value === value) return;
    this.value = value;
    for (const listener of this.listeners) listener();
  }
}

export interface Player {
  queue: string[];
  index: number;
  current?: Track;
  canPlayCurrent: boolean;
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
  move: (from: number, to: number) => void;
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
  ready: boolean;
  // The initial scan and its catalog are reconciled. A partial catalog is
  // playable but must not remove saved queue entries during restoration.
  restoreReady: boolean;
  onPlayed: (trackId: string) => void;
  onError: (track: Track) => void;
}

function load(key: string): Saved | undefined {
  try {
    const value = JSON.parse(window.localStorage.getItem(key) ?? "null") as Saved | null;
    return value && Array.isArray(value.queue) ? value : undefined;
  } catch {
    return undefined;
  }
}

// usePlayer plays the queue through one audio element that lives as long as
// the music window, so playback continues while the window is minimized.
export function usePlayer({ storageKey, tracks, ready, restoreReady, onPlayed, onError }: Options): Player {
  const saved = useMemo(() => load(storageKey), [storageKey]);
  const [state, setState] = useState<QueueState>(() =>
    saved ? { ...initialQueue, ...saved, queue: saved.queue, index: saved.index } : initialQueue,
  );
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const time = useMemo(() => new TimeStore(), []);
  // The audio element is made on first use and lives as long as the music window.
  const audioRef = useRef<HTMLAudioElement>(null);
  const media = useCallback(() => (audioRef.current ??= new Audio()), []);
  // The controls below read the latest queue and library without changing identity.
  const stateRef = useRef(state);
  const tracksRef = useRef(tracks);
  useLayoutEffect(() => {
    stateRef.current = state;
    tracksRef.current = tracks;
  });
  const loaded = useMemo(() => new LoadedSelectionStore(), []);
  const loadedSelection = useSyncExternalStore(loaded.subscribe, loaded.get);
  const wantPlay = useRef(false);
  const resumeAt = useRef(saved?.position ?? 0);
  // Where the current source starts in the track. A decoded track cannot
  // seek, so seeking loads its stream again from a new start.
  const offset = useRef(0);
  const listened = useRef({ seconds: 0, last: 0, counted: false });
  const errors = useRef(0);
  // The wait before an unplayable song is skipped.
  const skip = useRef<number>(undefined);
  const reportPlayed = useEffectEvent(onPlayed);
  const reportError = useEffectEvent(onError);

  const [generation, setGeneration] = useState(0);
  const [reconciled, setReconciled] = useState(false);
  // Finish restoring once, without treating a scan's partial list as final.
  // Explicit playback choices take ownership of the queue immediately.
  if (!reconciled && (ready || generation > 0)) {
    const complete = state.queue.every((id) => tracks.has(id));
    if (generation > 0 || complete || restoreReady) {
      setReconciled(true);
      if (generation === 0 && !complete) {
        const keep = state.queue.map((id, position) => ({ id, position })).filter((item) => tracks.has(item.id));
        const index = keep.findIndex((item) => item.position >= state.index);
        setState({
          ...state,
          queue: keep.map((item) => item.id),
          index: keep.length ? Math.max(0, index) : -1,
          original: state.original?.filter((id) => tracks.has(id)),
        });
      }
    }
  }

  const currentId = state.index >= 0 ? state.queue[state.index] : undefined;
  const current = currentId ? tracks.get(currentId) : undefined;
  const savedId = saved?.queue[saved.index];

  const start = useCallback(() => {
    wantPlay.current = true;
    const selection = loaded.get();
    const result = media().play();
    if (result)
      result.catch((error: unknown) => {
        // A newer load interrupts an earlier play; that is not a failure.
        if (loaded.get() !== selection || (error instanceof DOMException && error.name === "AbortError")) return;
        wantPlay.current = false;
        setPlaying(false);
      });
  }, [media, loaded]);

  // Load the current track whenever it changes, or when go() chose it again
  // (a new generation), so choosing the playing track restarts it.
  useEffect(() => {
    if (!currentId || !ready || !current) return;
    const previous = loaded.get();
    if (previous?.generation === generation && previous.id === currentId) return;
    if (generation === 0 && currentId !== savedId) resumeAt.current = 0;
    loaded.set({ generation, id: currentId, transcode: Boolean(current.transcode) });
    const duration = (current.durationMs ?? 0) / 1000;
    // A track that had played to its end starts again from the beginning.
    const resume = duration && resumeAt.current > duration - 2 ? 0 : resumeAt.current;
    const audio = media();
    audio.preload = "metadata";
    if (current.transcode) {
      offset.current = resume;
      resumeAt.current = 0;
      audio.src = streamURL(currentId, resume);
    } else {
      offset.current = 0;
      audio.src = streamURL(currentId);
    }
    listened.current = { seconds: 0, last: resume, counted: false };
    time.set({ position: resume, duration, buffered: 0 });
    if (wantPlay.current) start();
  }, [media, loaded, currentId, current, generation, ready, savedId, start, time]);

  useEffect(() => {
    const audio = media();
    audio.volume = state.volume;
    audio.muted = state.muted;
  }, [media, state.volume, state.muted]);

  const positionNow = useCallback(() => offset.current + (media().currentTime || 0), [media]);
  // The loaded stream keeps its format even when a partial catalog omits it.
  const decoding = useCallback(() => Boolean(loaded.get()?.transcode), [loaded]);

  // moveTo jumps within the current track: a decoded track reloads its
  // stream from there and keeps playing if it was.
  const moveTo = useCallback(
    (seconds: number) => {
      const target = Math.max(0, seconds);
      const id = loaded.get()?.id;
      const audio = media();
      if (id && decoding()) {
        const playing = !audio.paused;
        offset.current = target;
        audio.src = streamURL(id, target);
        if (playing) start();
        time.set({ buffered: target });
      } else audio.currentTime = target;
      listened.current.last = target;
      time.set({ position: target });
    },
    [media, decoding, start, time, loaded],
  );

  // release lets go of a decoded stream, which holds a media worker process
  // while it is open; playing loads it again from the same place.
  const release = useCallback(
    (at: number) => {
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
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({
          ...stateRef.current,
          position: stateRef.current.index < 0 ? 0 : positionNow() || resumeAt.current,
        }),
      );
    } catch {
      /* storage is optional */
    }
  }, [positionNow, storageKey]);
  useEffect(() => {
    save();
  }, [state, save]);

  const go = useCallback(
    (index: number, id: string | undefined, play = true) => {
      // Any choice of a song stands: the failed one is no longer waiting to be skipped.
      window.clearTimeout(skip.current);
      const available = id !== undefined && tracksRef.current.has(id);
      wantPlay.current = available && play;
      resumeAt.current = 0;
      if (!available) {
        loaded.set(undefined);
        offset.current = 0;
        const audio = media();
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        setPlaying(false);
        setLoading(false);
        time.set({ position: 0, duration: 0, buffered: 0 });
      }
      setGeneration((value) => value + 1);
      setState((value) => ({ ...value, index }));
    },
    [media, time, loaded],
  );

  const next = useCallback(
    (automatic = false) => {
      const value = stateRef.current;
      if (!value.queue.length) return;
      if (value.index < value.queue.length - 1) go(value.index + 1, value.queue[value.index + 1]);
      else if (value.repeat === "all") go(0, value.queue[0]);
      else if (automatic) {
        wantPlay.current = false;
        setPlaying(false);
        if (decoding()) release(0);
        else moveTo(0);
      } else go(0, value.queue[0], false);
    },
    [decoding, go, moveTo, release],
  );

  const previous = useCallback(() => {
    const value = stateRef.current;
    if (positionNow() > 3 || (value.index <= 0 && value.repeat !== "all")) {
      moveTo(0);
      return;
    }
    const index = value.index > 0 ? value.index - 1 : value.queue.length - 1;
    go(index, value.queue[index], wantPlay.current || !media().paused);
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
      const active = loaded.get();
      if (!heard.counted && heard.seconds >= countAfterSeconds && active) {
        heard.counted = true;
        reportPlayed(active.id);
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
    const onPlay = () => {
      setPlaying(true);
      errors.current = 0;
    };
    const onPause = () => {
      setPlaying(false);
      save();
    };
    const onWaiting = () => setLoading(true);
    const onPlaying = () => {
      setLoading(false);
      setPlaying(true);
    };
    const onEnded = () => {
      const heard = listened.current;
      const active = loaded.get();
      if (!heard.counted && active) {
        heard.counted = true;
        reportPlayed(active.id);
      }
      if (stateRef.current.repeat === "one") {
        moveTo(0);
        start();
        return;
      }
      next(true);
    };
    const onError = () => {
      setLoading(false);
      const id = loaded.get()?.id;
      const track = id ? tracksRef.current.get(id) : undefined;
      if (!track || !audio.getAttribute("src")) return;
      reportError(track);
      errors.current += 1;
      // Skip an unplayable file, but stop rather than spin through a queue
      // that cannot play at all.
      if (wantPlay.current && errors.current < 3 && stateRef.current.queue.length > 1) {
        window.clearTimeout(skip.current);
        skip.current = window.setTimeout(() => next(true), 1200);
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
  }, [media, decoding, loaded, moveTo, next, positionNow, save, start, time]);

  // Closing the window stops the music.
  useEffect(
    () => () => {
      window.clearTimeout(skip.current);
      save();
      // A remount, as StrictMode does in development, loads the track again
      // where it was.
      resumeAt.current = positionNow() || resumeAt.current;
      loaded.set(undefined);
      const audio = media();
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    },
    [media, positionNow, save, loaded],
  );

  const toggle = useCallback(() => {
    const { queue, index } = stateRef.current;
    if (!queue.length) return;
    const audio = media();
    if (audio.paused) {
      if (!tracksRef.current.has(queue[index]) && loaded.get()?.id !== queue[index]) return;
      // A manual play request owns this selection even when it reuses the
      // already-loaded source and doesn't advance the selection generation.
      setReconciled(true);
      if (!audio.getAttribute("src")) {
        const id = loaded.get()?.id;
        if (id && decoding()) {
          audio.src = streamURL(id, offset.current);
          start();
          return;
        }
        go(Math.max(0, index), queue[Math.max(0, index)]);
        return;
      }
      start();
    } else {
      wantPlay.current = false;
      audio.pause();
    }
  }, [media, decoding, go, start, loaded]);

  // A decoded track paused for a while gives its worker process back.
  // A restored track may first become available without changing its ID.
  const currentTranscoded = Boolean(current?.transcode);
  useEffect(() => {
    if (playing || (!currentTranscoded && !decoding())) return;
    const timer = window.setTimeout(() => {
      const audio = media();
      if (audio.paused && audio.getAttribute("src") && decoding()) release(positionNow());
    }, 30_000);
    return () => window.clearTimeout(timer);
  }, [media, currentId, currentTranscoded, decoding, generation, playing, positionNow, release]);

  const seek = useCallback(
    (seconds: number) => {
      if (Number.isFinite(seconds)) moveTo(seconds);
    },
    [moveTo],
  );

  const play = useCallback(
    (ids: string[], startAt = 0) => {
      if (!ids.length) return;
      const first = Math.min(Math.max(0, startAt), ids.length - 1);
      setState((value) =>
        value.shuffle
          ? {
              ...value,
              queue: [ids[first], ...shuffled(ids.filter((_, position) => position !== first))],
              original: ids,
              index: 0,
            }
          : { ...value, queue: ids, original: undefined, index: first },
      );
      go(stateRef.current.shuffle ? 0 : first, ids[first]);
    },
    [go],
  );

  const playShuffled = useCallback(
    (ids: string[]) => {
      if (!ids.length) return;
      const queue = shuffled(ids);
      setState((value) => ({ ...value, shuffle: true, queue, original: ids, index: 0 }));
      go(0, queue[0]);
    },
    [go],
  );

  const insert = useCallback(
    (ids: string[], after: boolean) => {
      if (!ids.length) return;
      const wasEmpty = !stateRef.current.queue.length;
      setState((value) => {
        if (!value.queue.length) return { ...value, queue: ids, index: 0, original: value.shuffle ? ids : undefined };
        const at = after ? value.index + 1 : value.queue.length;
        const queue = [...value.queue.slice(0, at), ...ids, ...value.queue.slice(at)];
        const original = value.original && [...value.original, ...ids];
        return { ...value, queue, original };
      });
      if (wasEmpty) go(0, ids[0]);
    },
    [go],
  );

  const jump = useCallback((index: number) => go(index, stateRef.current.queue[index]), [go]);

  const remove = useCallback(
    (index: number) => {
      const value = stateRef.current;
      if (index < 0 || index >= value.queue.length) return;
      const queue = value.queue.filter((_, position) => position !== index);
      const removedId = value.queue[index];
      const originalIndex = value.original?.indexOf(removedId) ?? -1;
      const original =
        value.original && originalIndex >= 0
          ? value.original.filter((_, position) => position !== originalIndex)
          : value.original;
      if (index === value.index) {
        const audio = media();
        if (!queue.length) {
          wantPlay.current = false;
          audio.pause();
          audio.removeAttribute("src");
          loaded.set(undefined);
          setState({ ...value, queue, original, index: -1 });
          return;
        }
        setState({ ...value, queue, original, index: Math.min(index, queue.length - 1) });
        const next = Math.min(index, queue.length - 1);
        go(next, queue[next], !audio.paused);
        return;
      }
      setState({ ...value, queue, original, index: index < value.index ? value.index - 1 : value.index });
    },
    [media, go, loaded],
  );

  const move = useCallback(
    (from: number, to: number) =>
      setState((value) => {
        if (from === to || from < 0 || from >= value.queue.length) return value;
        const queue = [...value.queue];
        const [id] = queue.splice(from, 1);
        const target = Math.max(0, Math.min(queue.length, to > from ? to - 1 : to));
        queue.splice(target, 0, id);
        let index = value.index;
        if (from === value.index) index = target;
        else if (from < value.index && target >= value.index) index -= 1;
        else if (from > value.index && target <= value.index) index += 1;
        return { ...value, queue, index };
      }),
    [],
  );

  const clearUpcoming = useCallback(
    () =>
      setState((value) => {
        const queue = value.queue.slice(0, value.index + 1);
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
      }),
    [],
  );

  const toggleShuffle = useCallback(
    () =>
      setState((value) => {
        const currentTrack = value.queue[value.index];
        if (!value.shuffle) {
          if (!value.queue.length) return { ...value, shuffle: true };
          const rest = value.queue.filter((_, position) => position !== value.index);
          return { ...value, shuffle: true, original: value.queue, queue: [currentTrack, ...shuffled(rest)], index: 0 };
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
          queue,
          index: Math.max(0, index),
        };
      }),
    [],
  );

  const cycleRepeat = useCallback(
    () =>
      setState((value) => ({
        ...value,
        repeat: value.repeat === "off" ? "all" : value.repeat === "all" ? "one" : "off",
      })),
    [],
  );
  const setVolume = useCallback(
    (volume: number) =>
      setState((value) => ({ ...value, volume: Math.min(1, Math.max(0, volume)), muted: volume <= 0 })),
    [],
  );
  const toggleMute = useCallback(
    () =>
      setState((value) => ({
        ...value,
        muted: !value.muted,
        volume: value.muted && value.volume === 0 ? 0.5 : value.volume,
      })),
    [],
  );

  // Media keys, headset buttons and the system media panel.
  useEffect(() => {
    const session = navigator.mediaSession;
    if (!session) return;
    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
      ["play", () => toggle()],
      ["pause", () => toggle()],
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
  }, [next, previous, seek, toggle]);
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
    index: state.index,
    current,
    canPlayCurrent:
      !!current || (!!currentId && loadedSelection?.id === currentId && loadedSelection.generation === generation),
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

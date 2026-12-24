// The film page's preview (M6-1), bound to the page: one player a page,
// made of its shared state (useCutStore), given the song and the pictures
// the player renders, the film as the timeline and the song structure say,
// and whether each video's proxy is made. The engine itself (the song as
// the clock, the pictures taking turns, the wait for a frame) is
// model/player.ts's; these hooks only bind it (docs/specs/videocut-web-layers.md,
// step 5).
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

import type { Shot } from "../../api/client";
import { FilmPlayer, type PlayerView } from "../../model/player";
import { useAnnounce } from "../shell/announce";
import { useNetwork } from "../shell/network";
import { perPage } from "../shell/resources";
import { useInterval } from "../shell/works";
import { type CutStore, useCut, useCutStore } from "./cutStore";
import { useImported, useSongStructure, useTimeline } from "./film";

export type { PlayerView, Trouble } from "../../model/player";

const PICTURE_COUNT = 6;

// PictureWait is how long a shot in front may show no frame before it says
// it failed: 10 seconds (M6-1), less in tests.
export const PictureWait = createContext(10_000);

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
 * is read, at the song's start.
 */
export function usePlayerMedia(workId: string) {
  const player = players(useCutStore());
  const audio = useRef<HTMLAudioElement>(null);
  const still = useRef<HTMLCanvasElement>(null);
  const [pictures] = useState(() => Array.from({ length: PICTURE_COUNT }, () => createRef<HTMLVideoElement>()));
  const timeline = useTimeline(workId, false).data;
  const song = useSongStructure(workId);
  const announce = useAnnounce();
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
  useEffect(() => player.onTrouble((trouble) => announce({ kind: "playTrouble", trouble })), [player, announce]);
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

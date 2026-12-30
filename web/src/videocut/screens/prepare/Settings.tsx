import { type KeyboardEvent, useEffect, useRef, useState } from "react";

import type { Catalog, Project } from "../../api/client";
import { trackProjectEvent, usePrepareScreen } from "../../app/prepare";
import { projectSongURL, releaseMedia, songAudioURL, useCatalog, usePreview } from "../../app/shell";
import { editable } from "../../lib/pages";
import { clock } from "../../lib/time";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import styles from "./prepare.module.css";

type Song = Pick<Catalog["songs"][number], "id" | "mood" | "duration" | "title"> & {
  highlightStart?: number;
  url: string;
};
type Mode = "highlight" | "whole";
const SAMPLE_SECONDS = 8;
const RETRY_AFTER = 10_000;
const COVER_ORDER = [1, 4, 8, 2, 5, 7, 6, 9, 3];

export function sampleStart(song: Pick<Song, "duration" | "highlightStart">) {
  return song.duration <= SAMPLE_SECONDS ? 0 : (song.highlightStart ?? (song.duration - SAMPLE_SECONDS) / 2);
}

// Each click owns its media element. A late rejection or ended event from
// the previous play can never clear the new row or show a spurious toast.
function useListen(workId: string) {
  const player = usePreview("song");
  const toast = useToast();
  const active = useRef<HTMLAudioElement | null>(null);
  const [listening, setListening] = useState<{ id: string; mode: Mode }>();
  useEffect(
    () => () => {
      const previous = active.current;
      active.current = null;
      if (previous) releaseMedia(previous);
    },
    [],
  );
  const stop = () => {
    const previous = active.current;
    active.current = null;
    player.stop();
    if (previous) releaseMedia(previous);
    setListening(undefined);
  };
  const toggle = (song: Song, mode: Mode) => {
    const stopping = listening?.id === song.id && listening.mode === mode;
    trackProjectEvent(workId, {
      name: mode === "highlight" ? "prep_music_preview_click" : "prep_music_full_click",
      at: new Date().toISOString(),
      data: { action: stopping ? "stop" : "play" },
    });
    stop();
    if (stopping) return;
    const audio = new Audio(song.url);
    active.current = audio;
    const start = mode === "highlight" ? sampleStart(song) : 0;
    audio.currentTime = start;
    const fail = () => {
      if (active.current !== audio) return;
      stop();
      toast(messages.previewSongFailed);
    };
    audio.onerror = fail;
    audio.onended = () => {
      if (active.current === audio) stop();
    };
    // Media time excludes loading and rebuffering.
    if (mode === "highlight")
      audio.ontimeupdate = () => {
        if (active.current === audio && audio.currentTime >= start + SAMPLE_SECONDS) stop();
      };
    setListening({ id: song.id, mode });
    void player.play(audio).then((ok) => {
      if (!ok) fail();
    });
  };
  return { listening, toggle, stop };
}

// Existing projects may still have imported songs. Keep their selected
// song available until another one is chosen, with no new upload entry.
export function MusicPicker({ work, locked }: { work: Project; locked: boolean }) {
  const catalog = useCatalog().data;
  const { settings } = usePrepareScreen();
  const toast = useToast();
  const song = work.settings.song;
  const before = editable(work.state);
  // The last catalog song the project had ready, kept on this device
  // (model/lastSong.ts, given by usePrepareScreen), so a reload or a window opened again keeps it: an
  // imported song found unusable before generating goes back to it
  // (这首歌识别不到节拍，换一首). A song gone from the catalog, as when it is
  // replaced, goes to the catalog's default.
  // The unusable song said, and the change tried for it: one that fails,
  // as when the network is down, is tried again a while later.
  const told = useRef<string>(undefined);
  const tried = useRef<string>(undefined);
  const [retry, setRetry] = useState(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(retryTimer.current), []);
  const { set, lastSongOf, rememberSong } = settings;
  useEffect(() => {
    if (song?.source === "builtin" && song.status === "ready") rememberSong(work.id, song.id);
    if (song?.status !== "unusable" || !before || !catalog) return;
    const attempt = `${song.id}:${retry}`;
    if (tried.current === attempt) return;
    tried.current = attempt;
    const gone = song.source === "builtin";
    if (told.current !== song.id) {
      told.current = song.id;
      const fallback = catalog.songs.find((s) => s.id === catalog.defaults.song);
      toast(gone ? messages.songGone(fallback?.title ?? "") : messages.noBeats);
    }
    // The last song kept may have left the catalog since: then its default.
    const last = lastSongOf(work.id);
    const back = last && catalog.songs.some((s) => s.id === last) ? last : catalog.defaults.song;
    void set({ builtinSong: gone ? catalog.defaults.song : back }).then((ok) => {
      if (ok) return;
      clearTimeout(retryTimer.current);
      retryTimer.current = setTimeout(() => setRetry((n) => n + 1), RETRY_AFTER);
    });
  }, [work.id, song?.id, song?.source, song?.status, before, catalog, toast, set, retry, lastSongOf, rememberSong]);

  const songs: Song[] = (catalog?.songs.slice(0, 9) ?? []).map((item) => ({ ...item, url: songAudioURL(item.id) }));
  if (song && !songs.some((item) => item.id === song.id)) {
    const legacy = catalog?.songs.find((item) => item.id === song.id);
    if (legacy) songs.splice(8, 1, { ...legacy, url: songAudioURL(legacy.id) });
    else if (song.source === "imported")
      songs.splice(8, 1, {
        ...song,
        duration: song.duration ?? 0,
        mood: messages.importedSong,
        url: projectSongURL(work.id),
      });
  }
  return (
    <section className={styles.music} aria-label={messages.music}>
      <h2 className={styles.settingsHead}>{messages.music}</h2>
      {catalog && (
        <SongList
          workId={work.id}
          key={locked ? "locked" : song?.source}
          songs={songs}
          selected={song?.id}
          disabled={!before || locked}
          choose={(id) => void set({ builtinSong: id })}
        />
      )}
    </section>
  );
}

function SongList({
  workId,
  songs,
  selected,
  disabled,
  choose,
}: {
  workId: string;
  songs: Song[];
  selected?: string;
  disabled: boolean;
  choose: (id: string) => void;
}) {
  const listen = useListen(workId);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = list.current;
    const row = box?.querySelector<HTMLElement>("[data-chosen]");
    if (!box || !row) return;
    const bottom = row.offsetTop + row.offsetHeight;
    if (row.offsetTop < box.scrollTop) box.scrollTop = row.offsetTop;
    else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight;
  }, [selected]);
  const browse = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const box = e.currentTarget;
    const row = box.firstElementChild as HTMLElement | null;
    if (!row) return;
    const next = row.nextElementSibling as HTMLElement | null;
    if (next) box.scrollTop += (e.key === "ArrowDown" ? 1 : -1) * (next.offsetTop - row.offsetTop);
  };
  return (
    <div
      className={styles.songs}
      ref={list}
      role="radiogroup"
      aria-label={messages.music}
      tabIndex={0}
      onKeyDown={browse}
    >
      {songs.map((item, i) => {
        const chosen = item.id === selected;
        return (
          <div className={styles.song} key={item.id} data-chosen={chosen || undefined}>
            <button
              type="button"
              aria-label={item.title}
              role="radio"
              aria-checked={chosen}
              className={styles.songTitle}
              disabled={disabled}
              onClick={() => {
                if (listen.listening?.id !== item.id) listen.stop();
                if (!chosen) choose(item.id);
              }}
            >
              <img alt="" src={`/assets/venus/cover-${COVER_ORDER[i]}.webp`} />
              <span>
                {item.title}
                <small>
                  {item.mood} · {clock(Math.round(item.duration)).padStart(5, "0")}
                </small>
              </span>
            </button>
            {(["highlight", "whole"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className={styles.listen}
                aria-pressed={listen.listening?.id === item.id && listen.listening.mode === mode}
                title={mode === "highlight" ? messages.listenTip : messages.wholeTip}
                aria-label={mode === "highlight" ? messages.listen(item.title) : messages.listenWhole(item.title)}
                onClick={() => listen.toggle(item, mode)}
              >
                {mode === "highlight" ? messages.highlightLabel : messages.whole}
              </button>
            ))}
          </div>
        );
      })}
    </div>
  );
}

export function AspectPicker({ work }: { work: Project }) {
  const catalog = useCatalog().data;
  const { settings } = usePrepareScreen();
  const { aspect } = work.settings;
  return (
    <section className={styles.setting} aria-label={messages.aspect}>
      <h3>{messages.aspect}</h3>
      <div role="radiogroup" aria-label={messages.aspect} className={styles.segmented}>
        {catalog?.aspects.map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={aspect === item.id}
            aria-label={item.label}
            disabled={!editable(work.state)}
            onClick={() => void settings.set({ aspect: item.id })}
          >
            <span className={styles.shape} data-portrait={item.id === "9:16" || undefined} />
            {item.id}
          </button>
        ))}
      </div>
    </section>
  );
}

/**
 * 成片时长 (docs/specs/venus-pick-by-pictures.md, 方案 2): the lengths the
 * song has, each with its seconds and one recommended for the videos chosen.
 * The server chooses it until the member does. A song still analysed has
 * none yet.
 */
export function LengthPicker({ work }: { work: Project }) {
  const { settings } = usePrepareScreen();
  const { length, lengths } = work.settings;
  return (
    <section className={styles.setting} aria-label={messages.durationLabel}>
      <h3>{messages.durationLabel}</h3>
      {lengths?.length ? (
        <div role="radiogroup" aria-label={messages.durationLabel} className={`${styles.segmented} ${styles.lengths}`}>
          {lengths.map((item) => (
            <button
              key={item.length}
              type="button"
              role="radio"
              aria-checked={length === item.length}
              disabled={!editable(work.state)}
              onClick={() => void settings.set({ length: item.length })}
            >
              <span>{messages.lengthSeconds(Math.round(item.seconds))}</span>{" "}
              <small>{messages.lengthNames[item.length]}</small>
              {item.recommended && <em>{messages.recommended}</em>}
            </button>
          ))}
        </div>
      ) : (
        <span className={styles.estimate}>—</span>
      )}
    </section>
  );
}

/**
 * 剪辑风格 (M4-4): the presets only. 自定义 and the words that followed any
 * style are gone from this version (用户 12-11); a project that has them
 * keeps them, and 生成设置 still shows them. A preset the catalog has not
 * open is greyed and says 未开放 (用户 12-30): aria-disabled, so the keyboard
 * still reaches it and a screen reader says so.
 */
export function StylePicker({ work }: { work: Project }) {
  const catalog = useCatalog().data;
  const { settings } = usePrepareScreen();
  const { style } = work.settings;
  // A saved 自定义 (用户 12-11, 交叉评审 #1076) or preset not open shows the
  // catalog default, which is what the server makes the film as.
  const selectedStyle = catalog?.styles.some((item) => item.open && item.id === style)
    ? style
    : catalog?.defaults.style;
  return (
    <section className={styles.setting} aria-label={messages.style}>
      <h3>{messages.style}</h3>
      <div role="radiogroup" aria-label={messages.style} className={styles.chips}>
        {catalog?.styles.map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={selectedStyle === item.id}
            aria-disabled={!item.open || undefined}
            disabled={!editable(work.state)}
            onClick={() => item.open && void settings.set({ style: item.id })}
          >
            <span>{item.label}</span>
            {!item.open && (
              <>
                {" "}
                <small>{messages.styleNotOpen}</small>
              </>
            )}
          </button>
        ))}
      </div>
    </section>
  );
}

// 生成设置 (M4-1 to M4-4): the song, the aspect, the film's length and the
// style, each saved as it changes (useSettings). Once generating was asked
// for they are the snapshot and read only.
import { Dialog } from "radix-ui";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { chooseFiles } from "../../../lib/pickedFiles";
import type { Catalog, Project } from "../../api/client";
import { useCatalog, useSettings } from "../../app/features";
import { lastSongOf, rememberSong } from "../../app/lastSong";
import { projectSongURL, songAudioURL } from "../../app/media";
import { usePreview } from "../../app/resources";
import { editable } from "../../lib/pages";
import { clock } from "../../lib/time";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import venus from "../../ui/venus.module.css";
import { useWindowRoot } from "../../ui/windowRoot";
import styles from "./prepare.module.css";

type Song = Catalog["songs"][number];

const SONG_FORMATS = /\.(mp3|m4a|wav)$/i;
const HIGHLIGHT_SECONDS = 15;

// How a row is being listened to (M4-1, A.1): 试听 plays the 15-second
// highlight and offers 听整首; once it is over only 听整首 stays; 听整首
// plays the whole song, 播放中, with 停止. Another row puts this one back.
// Before analysis, 试听 plays from the start until stopped or ended (用户 12-11).
type Listening = { id: string; mode: "highlight" | "heard" | "whole" | "fromStart" };

// Listenable is a row's song to listen to: a song of the catalog, or the
// project's imported one, whose highlight follows the same rule (M4-1).
type Listenable = { id: string; url: string; highlightStart?: number };

const ofCatalog = (song: Song): Listenable => ({
  id: song.id,
  url: songAudioURL(song.id),
  highlightStart: song.highlightStart,
});

// IMPORTED_ROW starts the imported song's row id, as a builtin's never does.
const IMPORTED_ROW = "imported:";

// RETRY_AFTER is how long the page waits to choose a song again for an
// unusable one, when choosing failed.
const RETRY_AFTER = 10_000;

// useListen plays one song at a time on the page's song preview. It shows
// no progress, only the row's words. imported is the imported song's row,
// while there is one.
function useListen(imported?: string) {
  const player = usePreview("song");
  const audio = useRef<HTMLAudioElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // The highlight waiting to start: its 15 seconds count from when it
  // plays, not from the click, so a slow load does not cut it short.
  const waiting = useRef<string>(undefined);
  // Each start's turn: a song that cannot be played, as when its file is
  // gone, puts its row back, unless it was stopped or another start came since.
  const turn = useRef(0);
  const [listening, setListening] = useState<Listening>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const stop = () => {
    turn.current += 1;
    clearTimeout(timer.current);
    waiting.current = undefined;
    player.stop();
    setListening(undefined);
  };
  // An imported song's row that goes while it plays, as when the song is
  // found unusable or another is imported, stops the sound: no row is left
  // to stop it (交叉评审 #1076).
  const rowGone = useEffectEvent(() => {
    if (!listening?.id.startsWith(IMPORTED_ROW) || listening.id === imported) return;
    stop();
  });
  // Deferred: stop sets state, which an effect may not do as it runs
  // (react-hooks set-state-in-effect, 交叉评审 #1076).
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) rowGone();
    });
    return () => {
      active = false;
    };
  }, [imported]);
  const start = (song: Listenable, mode: "highlight" | "whole" | "fromStart") => {
    const element = audio.current;
    if (!element) return;
    clearTimeout(timer.current);
    waiting.current = mode === "highlight" ? song.id : undefined;
    element.src = song.url;
    element.currentTime = mode === "highlight" ? (song.highlightStart ?? 0) : 0;
    const mine = ++turn.current;
    void player.play(element).then((played) => {
      if (!played && turn.current === mine) stop();
    });
    setListening({ id: song.id, mode });
  };
  const playing = () => {
    const id = waiting.current;
    if (id === undefined) return;
    waiting.current = undefined;
    timer.current = setTimeout(() => {
      player.stop();
      setListening({ id, mode: "heard" });
    }, HIGHLIGHT_SECONDS * 1000);
  };
  // 试听 again while it plays stops it.
  const preview = (song: Listenable) => {
    if (listening?.id === song.id && (listening.mode === "highlight" || listening.mode === "fromStart")) {
      stop();
      return;
    }
    start(song, song.highlightStart === undefined ? "fromStart" : "highlight");
  };
  const whole = (song: Listenable) => start(song, "whole");
  const of = (song: Listenable) => (listening?.id === song.id ? listening.mode : undefined);
  // An error, while loading or later, puts the row back too.
  const element = <audio ref={audio} onPlaying={playing} onEnded={stop} onError={stop} hidden />;
  return { preview, whole, stop, of, element };
}

/**
 * 配乐 (M4-1): three fixed songs, 音乐库 for the rest by mood, and 导入音乐.
 * 成片长度 (M4-3), read only, rides on its label row: the prototype has no
 * group for it.
 */
export function MusicPicker({ work }: { work: Project }) {
  const catalog = useCatalog().data;
  const settings = useSettings(work.id);
  const toast = useToast();
  const song = work.settings.song;
  const importedRow = song?.source === "imported" ? `${IMPORTED_ROW}${song.id}` : undefined;
  const listen = useListen(importedRow);
  const [library, setLibrary] = useState(false);
  // Before generating every setting changes; after, none does: an imported
  // song found unusable then is replaced by the server (song.replaced).
  const before = editable(work.state);
  // The last catalog song the project had ready, kept on this device
  // (app/lastSong.ts), so a reload or a window opened again keeps it: an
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
  const { set } = settings;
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
  }, [work.id, song?.id, song?.source, song?.status, before, catalog, toast, set, retry]);

  // 配乐 and the film's length, shown before the catalog is in too: the
  // length is the work's own (交叉评审).
  const head = (
    <div className={styles.groupHead}>
      <h3>{messages.music}</h3>
      <small>
        {work.settings.filmDuration
          ? messages.filmLength(clock(work.settings.filmDuration))
          : messages.filmLengthPending}
      </small>
    </div>
  );
  if (!catalog)
    return (
      <section className={styles.setting} aria-label={messages.music}>
        {head}
      </section>
    );
  const pinned = catalog.songs.filter((s) => s.pinned);
  const chosenBuiltin = song?.source === "builtin" ? catalog.songs.find((s) => s.id === song.id) : undefined;
  const extra = chosenBuiltin && !chosenBuiltin.pinned ? chosenBuiltin : undefined;
  const choose = (chosen: Song) => {
    setLibrary(false);
    void settings.set({ builtinSong: chosen.id }).then((ok) => {
      if (ok) toast(messages.chosenSong(chosen.title));
    });
  };
  const importMusic = () =>
    chooseFiles({ accept: "audio/mpeg,audio/mp4,audio/wav,.mp3,.m4a,.wav", multiple: false }, ([file]) => {
      if (!file) return;
      if (!SONG_FORMATS.test(file.name)) return toast(messages.songFormat);
      // The song playing goes with the row it had.
      listen.stop();
      // The same file again is the same song: found unusable, it is said again.
      told.current = undefined;
      tried.current = undefined;
      void settings.importSong(file);
    });
  const row = (item: Song) => (
    <SongRow
      key={item.id}
      song={ofCatalog(item)}
      title={item.title}
      tag={item.mood}
      length={clock(item.duration)}
      chosen={song?.source === "builtin" && song.id === item.id}
      disabled={!before}
      listen={listen}
      onChoose={() => choose(item)}
    />
  );
  return (
    <section className={styles.setting} aria-label={messages.music}>
      {head}
      {listen.element}
      <div role="radiogroup" aria-label={messages.music} className={styles.songs}>
        {pinned.map((item) => row(item))}
        {extra && row(extra)}
        {song?.source === "imported" && (
          <SongRow
            // Heard as soon as it is imported (用户 12-11): from its start
            // while it is analysed, from its highlight once allin1 finds it.
            song={{ id: importedRow ?? "", url: projectSongURL(work.id), highlightStart: song.highlightStart }}
            title={song.title}
            tag={messages.importedSong}
            note={
              song.status === "analysing"
                ? messages.analysingBeats
                : song.status === "unusable"
                  ? messages.unusableSong
                  : undefined
            }
            length={clock(song.duration ?? 0)}
            chosen
            disabled={!before}
            listen={listen}
          />
        )}
      </div>
      {before && (
        <div className={styles.settingActions}>
          <button type="button" className={styles.ghost} onClick={() => setLibrary(true)}>
            {messages.library}
          </button>
          <button type="button" className={styles.ghost} onClick={importMusic}>
            {messages.importMusic}
          </button>
        </div>
      )}
      {library && (
        <Library songs={catalog.songs} onClose={() => setLibrary(false)}>
          {(item) => row(item)}
        </Library>
      )}
    </section>
  );
}

// SongRow is a song's row: 试听, the title to choose it by, its category,
// what it is doing and its length. note says what an imported song is
// waiting for.
function SongRow({
  song,
  title,
  tag,
  note,
  length,
  chosen,
  disabled,
  listen,
  onChoose,
}: {
  song: Listenable;
  title: string;
  tag: string;
  note?: string;
  length: string;
  chosen: boolean;
  disabled: boolean;
  listen: ReturnType<typeof useListen>;
  onChoose?: () => void;
}) {
  const mode = listen.of(song);
  const previewing = mode === "highlight" || mode === "fromStart";
  return (
    <div className={styles.song} data-chosen={chosen || undefined}>
      <button
        type="button"
        className={styles.listen}
        aria-label={previewing ? messages.stopListening(title) : messages.listen(title)}
        // On hover: what a click does (the prototype's title; PRD 图标按钮都有tooltip).
        // A song not analysed yet has no highlight and plays from its start.
        title={
          previewing ? messages.stop : song.highlightStart === undefined ? messages.listenFromStart : messages.listenTip
        }
        onClick={() => listen.preview(song)}
      >
        {previewing ? "■" : "▶"}
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={chosen}
        className={styles.songTitle}
        disabled={disabled}
        onClick={onChoose}
      >
        {title}
      </button>
      <span className={styles.tag}>{tag}</span>
      <span className={styles.listening}>
        {note && <span className={styles.muted}>{note}</span>}
        {previewing && <span className={styles.muted}>{messages.listening}</span>}
        {mode === "whole" && <span className={styles.muted}>{messages.playing}</span>}
        {(mode === "highlight" || mode === "heard") && (
          <button type="button" className={styles.link} title={messages.wholeTip} onClick={() => listen.whole(song)}>
            {messages.whole}
          </button>
        )}
        {mode === "whole" && (
          <button type="button" className={styles.link} onClick={listen.stop}>
            {messages.stop}
          </button>
        )}
      </span>
      <span className={styles.muted}>{length}</span>
    </div>
  );
}

// Library is 音乐库: every song of the catalog, grouped by mood.
function Library({
  songs,
  onClose,
  children,
}: {
  songs: Song[];
  onClose: () => void;
  children: (song: Song) => ReactNode;
}) {
  const container = useWindowRoot();
  // The five categories in their order; one without songs is left out.
  const moods = messages.moods.filter((mood) => songs.some((song) => song.mood === mood));
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal container={container?.current}>
        <Dialog.Overlay className={venus.dialogBackdrop} />
        <Dialog.Content className={`${venus.dialog} ${styles.library}`} aria-describedby={undefined}>
          <Dialog.Title>{messages.library}</Dialog.Title>
          {moods.map((mood) => (
            <section key={mood} aria-label={mood}>
              <h4>{mood}</h4>
              {songs.filter((song) => song.mood === mood).map(children)}
            </section>
          ))}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** 比例 (M4-2): by the selected files until the member chooses one. */
export function AspectPicker({ work }: { work: Project }) {
  const catalog = useCatalog().data;
  const settings = useSettings(work.id);
  const { aspect, aspectMode } = work.settings;
  return (
    <section className={styles.setting} aria-label={messages.aspect}>
      <div className={styles.groupHead}>
        <h3>{messages.aspect}</h3>
        <small>{aspectMode === "auto" ? messages.autoAspect : messages.manualAspect}</small>
      </div>
      <div role="radiogroup" aria-label={messages.aspect} className={styles.segmented}>
        {catalog?.aspects.map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={aspect === item.id}
            disabled={!editable(work.state)}
            onClick={() => void settings.set({ aspect: item.id })}
          >
            <span className={styles.shape} data-portrait={item.id === "9:16" || undefined} />
            {item.label}
          </button>
        ))}
      </div>
    </section>
  );
}

/**
 * 剪辑风格 (M4-4): the presets only. 自定义 and the words that followed any
 * style are gone from this version (用户 12-11); a project that has them
 * keeps them, and 生成设置 still shows them.
 */
export function StylePicker({ work }: { work: Project }) {
  const catalog = useCatalog().data;
  const settings = useSettings(work.id);
  const { style } = work.settings;
  // A saved 自定义 shows the catalog default (用户 12-11, 交叉评审 #1076).
  const selectedStyle = catalog?.styles.some((item) => item.id === style) ? style : catalog?.defaults.style;
  return (
    <section className={styles.setting} aria-label={messages.style}>
      <div className={styles.groupHead}>
        <h3>{messages.style}</h3>
      </div>
      <div role="radiogroup" aria-label={messages.style} className={styles.chips}>
        {catalog?.styles.map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={selectedStyle === item.id}
            disabled={!editable(work.state)}
            onClick={() => void settings.set({ style: item.id })}
          >
            {item.label}
          </button>
        ))}
      </div>
    </section>
  );
}

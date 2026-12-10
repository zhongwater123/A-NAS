// 生成设置 (M4-1 to M4-4): the song, the aspect, the film's length and the
// style, each saved as it changes (useSettings). Once generating was asked
// for they are the snapshot and read only.
import { Dialog } from "radix-ui";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";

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
type Listening = { id: string; mode: "highlight" | "heard" | "whole" };

// Listenable is a row's song to listen to: a song of the catalog, or the
// project's imported one, whose highlight follows the same rule (M4-1).
type Listenable = { id: string; url: string; highlightStart: number };

const ofCatalog = (song: Song): Listenable => ({
  id: song.id,
  url: songAudioURL(song.id),
  highlightStart: song.highlightStart,
});

// RETRY_AFTER is how long the page waits to choose a song again for an
// unusable one, when choosing failed.
const RETRY_AFTER = 10_000;

// useListen plays one song at a time on the page's song preview. It shows
// no progress, only the row's words.
function useListen() {
  const player = usePreview("song");
  const audio = useRef<HTMLAudioElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // The highlight waiting to start: its 15 seconds count from when it
  // plays, not from the click, so a slow load does not cut it short.
  const waiting = useRef<string>(undefined);
  // Each start's turn: a song that cannot be played, as when its file is
  // gone, puts its row back, unless another start came since.
  const turn = useRef(0);
  const [listening, setListening] = useState<Listening>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const stop = () => {
    clearTimeout(timer.current);
    waiting.current = undefined;
    player.stop();
    setListening(undefined);
  };
  const start = (song: Listenable, mode: "highlight" | "whole") => {
    const element = audio.current;
    if (!element) return;
    clearTimeout(timer.current);
    waiting.current = mode === "highlight" ? song.id : undefined;
    element.src = song.url;
    element.currentTime = mode === "whole" ? 0 : song.highlightStart;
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
  // 试听 again while its highlight plays stops it.
  const highlight = (song: Listenable) =>
    listening?.id === song.id && listening.mode === "highlight" ? stop() : start(song, "highlight");
  const whole = (song: Listenable) => start(song, "whole");
  const of = (song: Listenable) => (listening?.id === song.id ? listening.mode : undefined);
  // An error, while loading or later, puts the row back too.
  const element = <audio ref={audio} onPlaying={playing} onEnded={stop} onError={stop} hidden />;
  return { highlight, whole, stop, of, element };
}

/** 配乐 (M4-1): three fixed songs, 音乐库 for the rest by mood, and 导入音乐. */
export function MusicPicker({ work }: { work: Project }) {
  const catalog = useCatalog().data;
  const settings = useSettings(work.id);
  const toast = useToast();
  const listen = useListen();
  const [library, setLibrary] = useState(false);
  const song = work.settings.song;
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
    if (gone && work.preparingAfterFailure) return;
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
  }, [work.id, work.preparingAfterFailure, song?.id, song?.source, song?.status, before, catalog, toast, set, retry]);

  const pinned = catalog?.songs.filter((s) => s.pinned) ?? [];
  const chosenBuiltin =
    song?.source === "builtin" && song.status === "ready" ? catalog?.songs.find((s) => s.id === song.id) : undefined;
  // A recovering work can keep its original song even after it leaves the catalog.
  const projectSong =
    song?.source === "imported" ||
    (song?.source === "builtin" && !chosenBuiltin && (!before || work.preparingAfterFailure))
      ? song
      : undefined;
  if (!catalog && !projectSong) return <section className={styles.setting} aria-label={messages.music} />;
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
      chosen={chosenBuiltin?.id === item.id}
      disabled={!before}
      listen={listen}
      onChoose={() => choose(item)}
    />
  );
  return (
    <section className={styles.setting} aria-label={messages.music}>
      <h3>
        {messages.music}
        <small>{messages.musicNote}</small>
      </h3>
      {listen.element}
      <div role="radiogroup" aria-label={messages.music} className={styles.songs}>
        {pinned.map((item) => row(item))}
        {extra && row(extra)}
        {projectSong && (
          <SongRow
            // The work's retained song plays from the same endpoint as an imported song.
            song={
              projectSong.highlightStart === undefined
                ? undefined
                : {
                    id: `${projectSong.source}:${projectSong.id}`,
                    url: projectSongURL(work.id),
                    highlightStart: projectSong.highlightStart,
                  }
            }
            title={projectSong.title}
            tag={projectSong.source === "imported" ? messages.importedSong : undefined}
            note={
              projectSong.status === "analysing"
                ? messages.analysingBeats
                : projectSong.status === "unusable"
                  ? messages.unusableSong
                  : undefined
            }
            length={clock(projectSong.duration ?? 0)}
            chosen
            disabled={!before || projectSong.source === "builtin"}
            listen={listen}
          />
        )}
      </div>
      {before && catalog && (
        <div className={styles.settingActions}>
          <button type="button" className={styles.link} onClick={() => setLibrary(true)}>
            {messages.library}
          </button>
          <button type="button" className={styles.link} onClick={importMusic}>
            {messages.importMusic}
          </button>
        </div>
      )}
      {library && catalog && (
        <Library songs={catalog.songs} onClose={() => setLibrary(false)}>
          {(item) => row(item)}
        </Library>
      )}
    </section>
  );
}

// SongRow is a song's row: 试听 (when there is a song to listen to yet),
// the title to choose it by, its category, what it is doing and its
// length. note says what an imported song is waiting for.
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
  song: Listenable | undefined;
  title: string;
  tag?: string;
  note?: string;
  length: string;
  chosen: boolean;
  disabled: boolean;
  listen: ReturnType<typeof useListen>;
  onChoose?: () => void;
}) {
  const mode = song && listen.of(song);
  return (
    <div className={styles.song} data-chosen={chosen || undefined}>
      {song ? (
        <button
          type="button"
          className={styles.listen}
          aria-label={mode === "highlight" ? messages.stopListening(title) : messages.listen(title)}
          onClick={() => listen.highlight(song)}
        >
          {mode === "highlight" ? "■" : "▶"}
        </button>
      ) : (
        <span />
      )}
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
      {tag && <span className={styles.tag}>{tag}</span>}
      <span className={styles.listening}>
        {note && <span className={styles.muted}>{note}</span>}
        {mode === "highlight" && <span className={styles.muted}>{messages.listening}</span>}
        {mode === "whole" && <span className={styles.muted}>{messages.playing}</span>}
        {song && (mode === "highlight" || mode === "heard") && (
          <button type="button" className={styles.link} onClick={() => listen.whole(song)}>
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
      <h3>
        {messages.aspect}
        <small>{aspectMode === "auto" ? messages.autoAspect : messages.manualAspect}</small>
      </h3>
      <div role="radiogroup" aria-label={messages.aspect} className={styles.segments}>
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

/** 成片长度 (M4-3): read only, the song's verse and chorus. */
export function FilmLength({ work }: { work: Project }) {
  const length = work.settings.filmDuration;
  return (
    <section className={styles.setting} aria-label={messages.filmLength}>
      <h3>{messages.filmLength}</h3>
      <p className={styles.muted}>{length ? messages.filmLengthValue(clock(length)) : messages.filmLengthPending}</p>
    </section>
  );
}

const CUSTOM = "custom";
const SAVE_AFTER = 800;
// 自定义's words at most (MaxVenusStyleText). The box counts UTF-16 units, so
// an emoji counts twice here: stricter than the server, which counts
// characters, and never refused by it.
const MAX_STYLE_TEXT = 100;

/**
 * 剪辑风格 (M4-4): the presets and 自定义. The member's words, saved as they
 * are written, follow whichever style is chosen (#778).
 */
export function StylePicker({ work }: { work: Project }) {
  const catalog = useCatalog().data;
  const settings = useSettings(work.id);
  const { style, styleText = "" } = work.settings;
  const [text, setText] = useState(styleText);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const note = useId();
  // The words not saved yet: leaving the field, as to click 开始生成, or
  // the page saves them at once rather than lose them. 开始生成 waits for
  // that save (useSettings).
  const unsaved = useRef<string>(undefined);
  // The words the project has, as last read.
  const kept = useRef(styleText);
  useEffect(() => {
    kept.current = styleText;
  }, [styleText]);
  const { set } = settings;
  const save = useCallback(() => {
    clearTimeout(timer.current);
    const value = unsaved.current;
    unsaved.current = undefined;
    if (value === undefined) return;
    void set({ styleText: value }).then((saved) => {
      // Not saved (the page said why): the field shows the words the
      // project has, which 开始生成 would take, unless newer ones were
      // written meanwhile.
      if (!saved && unsaved.current === undefined) setText(kept.current);
    });
  }, [set]);
  useEffect(() => save, [save]);
  const open = editable(work.state);
  const write = (value: string) => {
    setText(value);
    unsaved.current = value;
    clearTimeout(timer.current);
    timer.current = setTimeout(save, SAVE_AFTER);
  };
  const presets = [...(catalog?.styles ?? []), { id: CUSTOM, label: messages.customStyle }];
  return (
    <section className={styles.setting} aria-label={messages.style}>
      <h3>{messages.style}</h3>
      <div role="radiogroup" aria-label={messages.style} className={styles.segments}>
        {presets.map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={style === item.id}
            disabled={!open}
            onClick={() => void settings.set({ style: item.id })}
          >
            {item.label}
          </button>
        ))}
      </div>
      <textarea
        className={styles.styleText}
        aria-label={messages.customStyle}
        aria-describedby={note}
        placeholder={messages.customPlaceholder}
        maxLength={MAX_STYLE_TEXT}
        value={text}
        disabled={!open}
        onChange={(event) => write(event.target.value)}
        onBlur={save}
      />
      <p id={note} className={styles.styleNote}>
        {messages.customNote}
      </p>
    </section>
  );
}

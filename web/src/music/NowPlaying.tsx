import { type QueryClient, useQuery } from "@tanstack/react-query";
import { ChevronDown, Disc3, Mic2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { APIError, watchSession } from "../api/client";
import { coverURL, getLyrics, type Track } from "./api";
import { Cover, useMusic } from "./context";
import {
  activeLine,
  artistKey,
  artistLine,
  artistsOf,
  canSeekLyric,
  formatDuration,
  type Lyrics,
  parseLyrics,
  qualityOf,
  unknownAlbum,
} from "./library";
import styles from "./music.module.css";
import { usePlaybackTime } from "./player";

type LyricReceipt = { kind: "ready"; lyrics: Lyrics } | { kind: "missing" } | { kind: "denied" };

function useLyrics(track: Track | undefined, userId: string, client: QueryClient) {
  const [sameSession] = useState(watchSession);
  // A reopened reader must start fresh even before zero-time cache cleanup.
  const reader = useId();
  const authorized = sameSession();
  const available = Boolean(track?.lyrics);
  const trackId = track?.id;
  // Scanning replaces every track object. Read again only when this file,
  // its sidecar location or known availability changes, not on other songs'
  // progress. The API has no separate content revision for .lrc files.
  const read = useQuery(
    {
      queryKey: [
        "music",
        "lyrics",
        userId,
        reader,
        authorized,
        trackId,
        track?.spaceId,
        track?.folder,
        track?.name,
        track?.sizeBytes,
        track?.addedAt,
        available,
      ],
      enabled: Boolean(trackId && available && authorized),
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      queryFn: async ({ signal }): Promise<LyricReceipt> => {
        if (!trackId || !sameSession()) return { kind: "denied" };
        try {
          const text = await getLyrics(trackId, signal);
          signal.throwIfAborted();
          return sameSession() ? { kind: "ready", lyrics: parseLyrics(text) } : { kind: "denied" };
        } catch (error) {
          signal.throwIfAborted();
          const status = error instanceof APIError ? error.status : undefined;
          // Replace previous lyrics on a decisive response. An error that
          // keeps old data could show revoked lyrics after a later retry.
          if (!sameSession() || status === 401 || status === 403) return { kind: "denied" };
          if (status === 404) return { kind: "missing" };
          throw error;
        }
      },
    },
    client,
  );
  const denied = !authorized || read.data?.kind === "denied";
  return {
    lyrics: !denied && available && read.data?.kind === "ready" ? read.data.lyrics : undefined,
    loading: available && !denied && read.isPending,
    denied,
    failed: read.isError,
    fetching: read.isFetching,
    reload: available && !denied ? () => void read.refetch({ cancelRefetch: false }) : undefined,
  };
}

// NowPlaying is the immersive view of the playing song: large art on a
// blurred backdrop and lyrics that follow the music.
export function NowPlaying({
  userId,
  queryClient,
  onClose,
}: {
  userId: string;
  queryClient: QueryClient;
  onClose: (restoreFocus: boolean) => void;
}) {
  const stage = useRef<HTMLElement>(null);
  const music = useMusic();
  const track = music.player.current;
  const read = useLyrics(track, userId, queryClient);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        onClose(Boolean(stage.current?.contains(document.activeElement)));
      }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);

  if (!track) return null;
  const lyrics = read.lyrics?.lines.length ? read.lyrics : undefined;
  return (
    <section ref={stage} className={styles.muStage} aria-label="正在播放">
      {track.coverId && (
        <span
          className={styles.muStageBackdrop}
          style={{ backgroundImage: `url("${coverURL(track.coverId)}")` }}
          aria-hidden="true"
        />
      )}
      <button
        type="button"
        className={styles.muStageClose}
        aria-label="收起正在播放"
        onClick={() =>
          onClose(document.activeElement === document.body || Boolean(stage.current?.contains(document.activeElement)))
        }
      >
        <ChevronDown />
      </button>
      <div className={styles.muStageBody}>
        <div className={styles.muStageArt}>
          <Cover id={track.coverId} name={track.album || track.title} size="large" />
          <h2>{track.title}</h2>
          <p>
            {artistsOf(track).map((name, at) => (
              <span key={name}>
                {at > 0 && " / "}
                <button
                  type="button"
                  onClick={() => {
                    music.open({ kind: "artist", key: artistKey(name) });
                    onClose(false);
                  }}
                >
                  {name}
                </button>
              </span>
            ))}
          </p>
          <p className={styles.muStageAlbum}>
            <button
              type="button"
              onClick={() => {
                music.open({ kind: "album", id: track.albumId });
                onClose(false);
              }}
            >
              <Disc3 />
              {track.album || unknownAlbum}
            </button>
            <em>{qualityOf(track)}</em>
          </p>
        </div>
        <div className={styles.muStageLyrics}>
          <div className={styles.muLyricsActions}>
            {lyrics && (read.fetching || read.failed) && (
              <span role="status">
                {read.fetching ? "正在重新读取歌词…" : "歌词未能更新，显示的是上次读取的内容。"}
              </span>
            )}
            {read.reload && (
              <button type="button" disabled={read.fetching} onClick={read.reload}>
                重新读取歌词
              </button>
            )}
          </div>
          {lyrics ? (
            <LyricsView lyrics={lyrics} />
          ) : (
            <div className={styles.muStageNolyrics}>
              <Mic2 />
              <p role="status">
                {read.denied
                  ? "无法读取这首歌的歌词"
                  : read.loading
                    ? "正在载入歌词…"
                    : read.failed
                      ? "歌词暂时无法读取"
                      : "暂无歌词"}
              </p>
              {!read.denied && !read.loading && !read.failed && (
                <small>
                  把同名的 .lrc 歌词文件放在歌曲旁边，例如“{track.name.replace(/\.[^.]+$/, "")}
                  .lrc”，就能在这里看到随音乐滚动的歌词。
                </small>
              )}
              <dl>
                <dt>歌手</dt>
                <dd>{artistLine(track)}</dd>
                {track.year ? (
                  <>
                    <dt>年份</dt>
                    <dd>{track.year}</dd>
                  </>
                ) : null}
                {track.genres?.length ? (
                  <>
                    <dt>类型</dt>
                    <dd>{track.genres.join(" / ")}</dd>
                  </>
                ) : null}
                <dt>时长</dt>
                <dd>{formatDuration(track.durationMs)}</dd>
              </dl>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function LyricsView({ lyrics }: { lyrics: Lyrics }) {
  const { player } = useMusic();
  // Playback time changes several times per line. Only a new line changes the lyrics view.
  const active = usePlaybackTime(player, (time) => activeLine(lyrics, time.position, time.duration));
  const duration = usePlaybackTime(player, (time) => (lyrics.offsetApplied ? time.duration : 0));
  const container = useRef<HTMLDivElement>(null);
  // Reading back through the lyrics pauses following for a few seconds.
  const manual = useRef(0);
  const pointerActivated = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // A replaced lyric can reuse the focused row, but not its previous activation.
    pointerActivated.current = null;
  }, [lyrics]);
  useEffect(() => {
    const element = container.current;
    if (!element || active < 0 || Date.now() - manual.current < 4000) return;
    const focused = element.ownerDocument.activeElement;
    if (focused?.matches("button") && element.contains(focused) && pointerActivated.current !== focused) return;
    const line = element.children[active] as HTMLElement | undefined;
    if (!line) return;
    element.scrollTo({ top: line.offsetTop - element.clientHeight / 2 + line.clientHeight / 2, behavior: "smooth" });
  }, [active, lyrics]);

  return (
    <div
      ref={container}
      className={`${styles.muLyrics}${lyrics.synced ? ` ${styles.synced}` : ""}`}
      onWheel={() => {
        manual.current = Date.now();
      }}
      onTouchMove={() => {
        manual.current = Date.now();
      }}
    >
      {lyrics.lines.map((line, at) => (
        <p key={at} className={at === active ? styles.active : at < active ? styles.past : ""}>
          {lyrics.synced && canSeekLyric(lyrics, line, duration) ? (
            <button
              type="button"
              aria-current={at === active || undefined}
              onFocus={() => {
                pointerActivated.current = null;
              }}
              onClick={(event) => {
                if (!canSeekLyric(lyrics, line, player.time.get().duration)) return;
                // Keyboard and assistive-technology activation seek without leaving reading mode.
                pointerActivated.current = event.detail > 0 ? event.currentTarget : null;
                manual.current = 0;
                player.seek(line.time);
              }}
            >
              {line.text || "♪"}
            </button>
          ) : (
            line.text
          )}
        </p>
      ))}
    </div>
  );
}

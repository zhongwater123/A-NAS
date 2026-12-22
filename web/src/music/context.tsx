import { Disc3, ListMusic, Mic2, Music2 } from "lucide-react";
import { createContext, type ReactNode, type RefObject, useContext, useLayoutEffect, useRef, useState } from "react";

import { MenuItem } from "../ui/Menu";
import { coverURL, type Playlist } from "./api";
import { CoverRecoveryProvider, useFailedCoverRecovery } from "./coverRecovery";
import { hue, type LibraryIndex } from "./library";
import styles from "./music.module.css";
import type { Player } from "./player";

// Place is what the main area shows; detail places sit on a back stack.
// A configured source keeps its identity across a move; its descendants have
// path components relative to that source (the catalog has no child IDs).
export type SourceRoot = { spaceId: string; folderId: string; relative?: string[] };

export type Place =
  | { kind: "songs" }
  | { kind: "folders"; key?: string; sourceRoot?: SourceRoot }
  | { kind: "albums" }
  | { kind: "album"; id: string }
  | { kind: "genres" }
  | { kind: "genre"; key: string }
  | { kind: "artists" }
  | { kind: "artist"; key: string }
  | { kind: "recent" }
  | { kind: "favorites" }
  | { kind: "playlist"; id: string }
  | { kind: "search" };

// MenuTarget is what a context menu acts on. Positions name the rows of a
// playlist, where one track can appear twice.
export interface TrackMenuOrigin {
  isCurrent: () => boolean;
  restoreFocus: () => void;
  allowFocusAfterPlaylistRemoval?: () => void;
}

export interface MenuTarget {
  ids: string[];
  playlist?: { id: string; positions: number[] };
}

export interface PendingMusicRead {
  failed: boolean;
  retry: () => void;
}

// An unknown collection is not an empty one. In a menu the retry is a menu
// item, so the arrow keys reach it, and retrying leaves the menu open.
export function MusicReadNotice({
  name,
  read,
  inMenu = false,
}: {
  name: string;
  read: PendingMusicRead;
  inMenu?: boolean;
}) {
  const label = `重试读取${name}`;
  return (
    <div>
      <p className={styles.muMenuTitle} role="status">
        {read.failed ? `暂时无法读取${name}` : `正在读取${name}…`}
      </p>
      {read.failed &&
        (inMenu ? (
          <MenuRetry label={label} retry={read.retry} />
        ) : (
          <button type="button" className={styles.muSecondary} onClick={read.retry}>
            {label}
          </button>
        ))}
    </div>
  );
}

// The read that lands replaces this item. If the item still has the focus
// then, its menu takes it, so the keyboard stays in the menu.
function MenuRetry({ label, retry }: { label: string; retry: () => void }) {
  const own = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const wrapper = own.current;
    return () => {
      const menu = wrapper?.closest<HTMLElement>("[role=menu]");
      if (wrapper && menu && wrapper.contains(wrapper.ownerDocument.activeElement)) menu.focus({ preventScroll: true });
    };
  }, []);
  return (
    <span ref={own}>
      <MenuItem
        asButton
        onSelect={(event) => {
          event.preventDefault();
          retry();
        }}
      >
        {label}
      </MenuItem>
    </span>
  );
}

export interface Music {
  index: LibraryIndex;
  player: Player;
  favorites: ReadonlySet<string>;
  favoriteLocked?: ReadonlySet<string>;
  favoritesReady: boolean;
  playlists: Playlist[];
  playlistsPending?: PendingMusicRead;
  open: (place: Place) => void;
  markFavorites: (trackIds: readonly string[], on: boolean) => void;
  toggleFavorite: (trackId: string) => void;
  showMenu: (point: { clientX: number; clientY: number; keyboardOrigin?: TrackMenuOrigin }, target: MenuTarget) => void;
  // A missing playlist ID asks for a new playlist's name first.
  addToPlaylist: (playlistId: string | undefined, ids: string[]) => void;
}

export const MusicContext = createContext<Music | null>(null);

export function MusicProviders({ value, shown, children }: { value: Music; shown: boolean; children: ReactNode }) {
  return (
    <MusicContext.Provider value={value}>
      <CoverRecoveryProvider shown={shown}>{children}</CoverRecoveryProvider>
    </MusicContext.Provider>
  );
}

export function useMusic(): Music {
  const music = useContext(MusicContext);
  if (!music) throw new Error("useMusic outside the music window");
  return music;
}

// dragType carries track IDs from a list to a playlist, the queue or another
// row of the same playlist.
export const dragType = "application/x-anas-music-tracks";
export interface DragPayload {
  ids: string[];
  playlist?: { id: string; positions: number[] };
}

export function readDrag(transfer: DataTransfer): DragPayload | undefined {
  try {
    const value = JSON.parse(transfer.getData(dragType)) as DragPayload;
    return Array.isArray(value.ids) ? value : undefined;
  } catch {
    return undefined;
  }
}

export const carriesTracks = (transfer: DataTransfer) => Array.from(transfer.types).includes(dragType);

type CoverKind = "album" | "artist" | "playlist" | "track";

const fallbackIcons = { album: Disc3, artist: Mic2, playlist: ListMusic, track: Music2 };

// Cover shows album art, or a coloured tile named after the album or artist
// while there is none or it fails to load.
export function Cover({
  id,
  name,
  kind = "album",
  size = "small",
  className = "",
}: {
  id?: string;
  name: string;
  kind?: CoverKind;
  size?: "small" | "large";
  className?: string;
}) {
  if (!id) return <CoverFallback name={name} kind={kind} className={className} />;
  const src = coverURL(id, size);
  // A different artwork URL starts a fresh attempt without retaining an old placeholder.
  return <CoverImage key={src} src={src} name={name} kind={kind} className={className} />;
}

function CoverImage({ src, name, kind, className }: FallbackProps & { src: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <RecoveringCoverFallback name={name} kind={kind} className={className} retry={() => setFailed(false)} />;
  }
  return (
    <span className={`${styles.muCover} ${styles[kind] ?? ""} ${className}`}>
      <img src={src} alt="" loading="lazy" draggable={false} onError={() => setFailed(true)} />
    </span>
  );
}

type FallbackProps = { name: string; kind: CoverKind; className: string };

function RecoveringCoverFallback(props: FallbackProps & { retry: () => void }) {
  const root = useFailedCoverRecovery(props.retry);
  return <CoverFallback {...props} root={root} />;
}

function CoverFallback({ name, kind, className, root }: FallbackProps & { root?: RefObject<HTMLSpanElement | null> }) {
  const Icon = fallbackIcons[kind];
  const shade = hue(name || kind);
  return (
    <span
      ref={root}
      className={`${styles.muCover} ${styles[kind] ?? ""} ${styles.fallback} ${className}`}
      style={{ background: `linear-gradient(140deg, hsl(${shade} 62% 72%), hsl(${(shade + 40) % 360} 58% 52%))` }}
    >
      <Icon aria-hidden="true" />
    </span>
  );
}

// Mosaic shows up to four distinct covers of a playlist's albums.
export function Mosaic({ coverIds, name }: { coverIds: string[]; name: string }) {
  if (coverIds.length < 4) return <Cover id={coverIds[0]} name={name} kind="playlist" size="large" />;
  return (
    <span className={`${styles.muCover} ${styles.muMosaic}`}>
      {coverIds.slice(0, 4).map((id) => (
        <Cover key={id} id={id} name={name} kind="playlist" />
      ))}
    </span>
  );
}

// Equalizer marks the track that is playing.
export function Equalizer({ paused }: { paused: boolean }) {
  return (
    <span className={`${styles.muEq}${paused ? ` ${styles.paused}` : ""}`} aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

import { useVirtualizer } from "@tanstack/react-virtual";
import { Clock3, Heart, Play } from "lucide-react";
import {
  DragEvent,
  KeyboardEvent,
  MouseEvent,
  ReactNode,
  RefObject,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { rowGestures } from "../ui/rowGestures";
import type { Track } from "./api";
import { Cover, carriesTracks, dragType, Equalizer, useMusic } from "./context";
import { artistKey, artistLine, artistsOf, formatDuration, lossless, qualityOf, unknownAlbum } from "./library";
import styles from "./music.module.css";

export interface TrackListProps {
  tracks: Track[];
  scrollRef: RefObject<HTMLDivElement | null>;
  // "number" shows each track's number on its album instead of its row.
  numbering?: "row" | "album";
  showAlbum?: boolean;
  // An extra column, such as when a track was played.
  extra?: { label: string; render: (track: Track, position: number) => ReactNode };
  onPlay: (position: number) => void;
  // The memoized visible-to-original mapping also identifies this projection.
  playlist?: { id: string; slots: readonly number[]; reorder: (fromSlots: number[], toRow: number) => void };
}

const rowHeight = 54;

// dragLabel is the small pill that follows the pointer while dragging songs.
function dragLabel(count: number): HTMLElement {
  const label = document.createElement("div");
  label.className = styles.muDragLabel;
  label.textContent = count === 1 ? "1 首歌曲" : `${count} 首歌曲`;
  document.body.appendChild(label);
  window.setTimeout(() => label.remove(), 0);
  return label;
}

// TrackList is a virtualized song table that shares its scroll container with
// the header above it. Click selects, Ctrl/Shift extend the selection, a
// double click or Enter plays, and the context menu acts on the selection.
export function TrackList({
  tracks,
  scrollRef,
  numbering = "row",
  showAlbum = true,
  extra,
  onPlay,
  playlist,
}: TrackListProps) {
  const music = useMusic();
  const listRef = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const rowId = useId();
  const [active, setActive] = useState<number>();
  const [anchor, setAnchor] = useState(-1);
  const playlistDrag = useRef<{ slots: readonly number[]; from: number[]; data: string }>(undefined);
  const [drop, setDrop] = useState<{ row: number; slots: readonly number[] }>();
  const dropAt = drop?.slots === playlist?.slots ? drop?.row : undefined;
  const [margin, setMargin] = useState(0);
  useLayoutEffect(() => {
    const list = listRef.current;
    const scroller = scrollRef.current;
    if (!list || !scroller) return;
    const measure = () =>
      setMargin(list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller.firstElementChild ?? scroller);
    return () => observer.disconnect();
  }, [scrollRef]);
  // Selection is by row; a new list starts without one.
  const identity = useMemo(() => tracks.map((track) => track.id).join("\n"), [tracks]);
  const scope = useMemo(() => ({ identity, playlistId: playlist?.id }), [identity, playlist?.id]);
  const owner = useRef<typeof scope>(undefined);
  useLayoutEffect(() => {
    owner.current = scope;
    return () => {
      owner.current = undefined;
    };
  }, [scope]);
  // A keyboard removal may empty the playlist only after the menu has given
  // the grid its focus back: playlist writes land through the query cache,
  // which renders after the menu closes. The playlist region then keeps it.
  const removalFallback = useRef<HTMLElement>(undefined);
  useLayoutEffect(() => {
    const grid = listRef.current;
    return () => {
      const view = removalFallback.current;
      if (view?.isConnected && grid?.contains(grid.ownerDocument.activeElement)) view.focus({ preventScroll: true });
    };
  }, []);
  const [selectedFor, setSelectedFor] = useState(scope);
  if (selectedFor !== scope) {
    setSelectedFor(scope);
    setSelected(new Set());
    setAnchor(-1);
    setActive(undefined);
  }

  const virtualizer = useVirtualizer({
    count: tracks.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 12,
    scrollMargin: margin,
    // The column heads stay above the rows: 36px and their margin.
    scrollPaddingStart: 40,
    // The scroller is the parent's element, whose ref React attaches after this
    // component's layout effects on mount: the virtualizer can measure it only
    // on a later render, and until then initialRect decides which rows show.
    initialRect: { width: 0, height: 900 },
  });

  const select = useCallback(
    (position: number, event: Pick<MouseEvent, "ctrlKey" | "metaKey" | "shiftKey">) => {
      if (event.shiftKey && anchor >= 0) {
        const range = new Set<number>();
        for (let index = Math.min(anchor, position); index <= Math.max(anchor, position); index++) range.add(index);
        setSelected(range);
        return;
      }
      if (event.ctrlKey || event.metaKey) {
        setSelected((current) => {
          const next = new Set(current);
          if (next.has(position)) next.delete(position);
          else next.add(position);
          return next;
        });
      } else setSelected(new Set([position]));
      setAnchor(position);
    },
    [anchor],
  );

  const chosen = (position: number) => {
    const rows = selected.has(position) ? [...selected].sort((a, b) => a - b) : [position];
    return { rows, ids: rows.map((row) => tracks[row].id) };
  };

  const openMenu = (event: Parameters<typeof music.showMenu>[0], position: number) => {
    removalFallback.current = undefined;
    setActive(position);
    if (!selected.has(position)) {
      setSelected(new Set([position]));
      setAnchor(position);
    }
    const { rows, ids } = chosen(position);
    const grid = listRef.current;
    const before = grid?.ownerDocument.activeElement;
    const origin =
      event.keyboardOrigin ??
      (grid && {
        isCurrent: () => grid.isConnected && owner.current === scope,
        restoreFocus: () => {
          if (grid.isConnected && owner.current === scope && before instanceof HTMLElement && grid.contains(before))
            before.focus({ preventScroll: true });
        },
      });
    music.showMenu(
      { clientX: event.clientX, clientY: event.clientY, keyboardOrigin: origin ?? undefined },
      {
        ids,
        playlist: playlist ? { id: playlist.id, positions: rows.map((row) => playlist.slots[row]) } : undefined,
      },
    );
  };

  const startDrag = (event: DragEvent, position: number) => {
    if (!selected.has(position)) {
      setSelected(new Set([position]));
      setAnchor(position);
    }
    const { rows, ids } = chosen(position);
    event.dataTransfer.effectAllowed = playlist ? "copyMove" : "copy";
    const data = JSON.stringify({ ids, playlist: playlist ? { id: playlist.id, positions: rows } : undefined });
    event.dataTransfer.setData(dragType, data);
    // Only this list may move these slots. The IDs in the transferable
    // payload still work for copying into a different list or the queue.
    playlistDrag.current = playlist
      ? { slots: playlist.slots, from: rows.map((row) => playlist.slots[row]), data }
      : undefined;
    event.dataTransfer.setDragImage(dragLabel(ids.length), 16, 16);
  };

  const finishDrag = () => {
    playlistDrag.current = undefined;
    setDrop(undefined);
  };

  const dropProps = (position: number) =>
    playlist
      ? {
          onDragOver: (event: DragEvent) => {
            if (playlistDrag.current?.slots !== playlist.slots || !carriesTracks(event.dataTransfer)) return;
            event.preventDefault();
            const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
            const row = event.clientY > box.top + box.height / 2 ? position + 1 : position;
            setDrop((current) =>
              current?.row === row && current.slots === playlist.slots ? current : { row, slots: playlist.slots },
            );
          },
          onDrop: (event: DragEvent) => {
            const drag = playlistDrag.current;
            const target = dropAt ?? position;
            finishDrag();
            // A save/rollback or library read may have shifted the rows
            // underneath the drag, even when the picked songs still exist.
            if (drag?.slots !== playlist.slots || drag.data !== event.dataTransfer.getData(dragType)) return;
            event.preventDefault();
            event.stopPropagation();
            playlist.reorder(drag.from, target);
            setSelected(new Set());
          },
        }
      : {};

  const items = virtualizer.getVirtualItems();
  const activeRow = items.find((item) => item.index === active);
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!tracks.length || event.altKey) return;
    const grid = event.currentTarget;
    const target = event.target;
    if (
      (event.key === "a" || event.key === "A") &&
      (event.ctrlKey || event.metaKey) &&
      target instanceof HTMLElement &&
      grid.contains(target) &&
      !target.closest("input, textarea, select, [contenteditable=true]")
    ) {
      event.preventDefault();
      setSelected(new Set(tracks.map((_, i) => i)));
      return;
    }
    // A song's own controls handle their remaining keys.
    if (target !== grid) return;
    let position = active;
    if (position === undefined && selected.size) {
      for (const row of selected) if (position === undefined || row < position) position = row;
    }
    if (event.key === "Enter" && position !== undefined) {
      event.preventDefault();
      onPlay(position);
    } else if (!event.ctrlKey && !event.metaKey) {
      const key = event.key;
      if (key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End") {
        event.preventDefault();
        const next =
          key === "Home"
            ? 0
            : key === "End"
              ? tracks.length - 1
              : key === "ArrowDown"
                ? Math.min((position ?? -1) + 1, tracks.length - 1)
                : Math.max((position ?? 1) - 1, 0);
        setActive(next);
        virtualizer.scrollToIndex(next, { align: "auto" });
      } else if (key === " " && active !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        select(active, event);
      } else if (key === "ContextMenu" || (key === "F10" && event.shiftKey)) {
        if (!activeRow && position !== undefined && !items.some((item) => item.index === position)) return;
        const row = grid.ownerDocument.getElementById(rowId + "-" + (position ?? 0));
        if (!row) return;
        event.preventDefault();
        setActive(position ?? 0);
        const box = row.getBoundingClientRect();
        const playlistView = playlist ? scrollRef.current : null;
        let removalFocus: Element | null = null;
        openMenu(
          {
            clientX: box.left,
            clientY: box.bottom,
            keyboardOrigin: {
              isCurrent: () => grid.isConnected && owner.current === scope,
              allowFocusAfterPlaylistRemoval: () => {
                removalFocus = grid.ownerDocument.activeElement;
                removalFallback.current = playlistView ?? undefined;
              },
              restoreFocus: () => {
                if (grid.isConnected && owner.current === scope) grid.focus({ preventScroll: true });
                else if (
                  removalFocus &&
                  (grid.ownerDocument.activeElement === removalFocus ||
                    grid.ownerDocument.activeElement === grid.ownerDocument.body) &&
                  !grid.isConnected &&
                  playlistView?.isConnected &&
                  scrollRef.current === playlistView &&
                  playlistView.dataset.playlistId === playlist?.id &&
                  !playlistView.querySelector('[role="grid"]')
                ) {
                  // Optimistic removal can unmount the focused grid before the menu closes.
                  playlistView.focus({ preventScroll: true });
                }
                removalFocus = null;
              },
            },
          },
          position ?? 0,
        );
      }
    }
  };

  const currentId = music.player.current?.id;
  return (
    <div
      ref={listRef}
      className={`${styles.muTracks}${showAlbum ? "" : ` ${styles.noAlbum}`}${extra ? ` ${styles.withExtra}` : ""}`}
      role="grid"
      aria-label="歌曲"
      aria-rowcount={tracks.length}
      aria-activedescendant={activeRow ? rowId + "-" + activeRow.index : undefined}
      tabIndex={0}
      onKeyDown={onKey}
      onDragEnd={finishDrag}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setDrop(undefined);
      }}
    >
      <div className={styles.muTrackHead} role="row">
        <span>#</span>
        <span>标题</span>
        <span className={styles.muColArtist}>歌手</span>
        {showAlbum && <span className={styles.muColAlbum}>专辑</span>}
        {extra && <span className={styles.muColExtra}>{extra.label}</span>}
        <span className={styles.muColTime} aria-label="时长">
          <Clock3 />
        </span>
        <span />
      </div>
      <div className={styles.muTrackBody} style={{ height: virtualizer.getTotalSize() }}>
        {items.map((item) => {
          const track = tracks[item.index];
          return (
            <TrackRow
              key={`${track.id}:${item.index}`}
              rowId={rowId + "-" + item.index}
              active={item.index === active}
              track={track}
              position={item.index}
              top={item.start - virtualizer.options.scrollMargin}
              numbering={numbering}
              showAlbum={showAlbum}
              extra={extra?.render(track, item.index)}
              selected={selected.has(item.index)}
              current={track.id === currentId}
              paused={!music.player.playing}
              favorite={music.favoritesReady ? music.favorites.has(track.id) : undefined}
              dropBefore={dropAt === item.index}
              dropAfter={dropAt === tracks.length && item.index === tracks.length - 1}
              onSelect={(position, event) => {
                setActive(undefined);
                select(position, event);
              }}
              onPlay={onPlay}
              onMenu={openMenu}
              onDragStart={startDrag}
              dropProps={dropProps(item.index)}
            />
          );
        })}
      </div>
    </div>
  );
}

interface RowProps {
  rowId: string;
  active: boolean;
  track: Track;
  position: number;
  top: number;
  numbering: "row" | "album";
  showAlbum: boolean;
  extra?: ReactNode;
  selected: boolean;
  current: boolean;
  paused: boolean;
  favorite?: boolean;
  dropBefore: boolean;
  dropAfter: boolean;
  onSelect: (position: number, event: MouseEvent) => void;
  onPlay: (position: number) => void;
  onMenu: (event: MouseEvent, position: number) => void;
  onDragStart: (event: DragEvent, position: number) => void;
  dropProps: object;
}

function TrackRow({
  rowId,
  active,
  track,
  position,
  top,
  numbering,
  showAlbum,
  extra,
  selected,
  current,
  paused,
  favorite,
  dropBefore,
  dropAfter,
  onSelect,
  onPlay,
  onMenu,
  onDragStart,
  dropProps,
}: RowProps) {
  const music = useMusic();
  const number = numbering === "album" ? track.trackNo || position + 1 : position + 1;
  const artists = artistsOf(track);
  return (
    <div
      className={`${styles.muTrack}${selected ? ` ${styles.selected}` : ""}${current ? ` ${styles.current}` : ""}${dropBefore ? ` ${styles.dropBefore}` : ""}${dropAfter ? ` ${styles.dropAfter}` : ""}`}
      id={rowId}
      data-keyboard-active={active || undefined}
      role="row"
      aria-selected={selected}
      aria-rowindex={position + 1}
      style={{ transform: `translateY(${top}px)` }}
      {...rowGestures({
        open: () => onPlay(position),
        select: (event: MouseEvent) => onSelect(position, event),
        draggable: true,
      })}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(event, position);
      }}
      onDragStart={(event) => onDragStart(event, position)}
      {...dropProps}
    >
      <span className={styles.muTrackIndex}>
        {current ? <Equalizer paused={paused} /> : <span className="mu-track-number">{number}</span>}
        <button
          type="button"
          className={styles.muTrackPlay}
          aria-label={`播放 ${track.title}`}
          onClick={(event) => {
            event.stopPropagation();
            onPlay(position);
          }}
        >
          <Play />
        </button>
      </span>
      <span className={styles.muTrackTitle}>
        <Cover id={track.coverId} name={track.album || track.title} kind="track" />
        <span className={styles.muTrackName}>
          <strong title={track.title}>
            {track.title}
            {lossless(track) && <em className={styles.muBadge}>{qualityOf(track)}</em>}
          </strong>
          <small className={styles.muTrackSub}>{artistLine(track)}</small>
        </span>
      </span>
      <span className={`${styles.muColArtist} ${styles.muLinks}`}>
        {artists.map((name, at) => (
          <span key={name}>
            {at > 0 && " / "}
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                music.open({ kind: "artist", key: artistKey(name) });
              }}
            >
              {name}
            </button>
          </span>
        ))}
      </span>
      {showAlbum && (
        <span className={`${styles.muColAlbum} ${styles.muLinks}`}>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              music.open({ kind: "album", id: track.albumId });
            }}
          >
            {track.album || unknownAlbum}
          </button>
        </span>
      )}
      {extra !== undefined && <span className={styles.muColExtra}>{extra}</span>}
      <span className={styles.muColTime}>{formatDuration(track.durationMs)}</span>
      <span className={styles.muTrackLike}>
        {favorite !== undefined && (
          <button
            type="button"
            className={favorite ? styles.on : ""}
            aria-label={favorite ? "取消收藏" : "收藏"}
            aria-pressed={favorite}
            disabled={music.favoriteLocked?.has(track.id)}
            onClick={(event) => {
              event.stopPropagation();
              music.toggleFavorite(track.id);
            }}
          >
            <Heart />
          </button>
        )}
      </span>
    </div>
  );
}

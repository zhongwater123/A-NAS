import { GripVertical, ListMusic, X } from "lucide-react";
import { DragEvent, type MouseEvent, memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { Track } from "./api";
import { Cover, carriesTracks, Equalizer, readDrag, useMusic } from "./context";
import { artistLine, formatDuration } from "./library";
import styles from "./music.module.css";

const queueDrag = "application/x-anas-music-queue";

type QueueDragSource = { from: number; queue: string[]; traversal: number };
type QueueHover = "append" | { source: QueueDragSource; at: number | "tail" };

const QueueRow = memo(function QueueRow({
  position,
  track,
  target,
  onStart,
  onEnd,
  onDrop,
  jump,
  remove,
}: {
  position: number;
  track?: Track;
  target: boolean;
  onStart: (position: number) => void;
  onEnd: () => void;
  onDrop: (event: DragEvent, position: number) => void;
  jump: (position: number) => void;
  remove: (position: number, button: HTMLButtonElement) => void;
}) {
  return (
    <div
      className={`${styles.muQueueItem}${target ? ` ${styles.dropBefore}` : ""}`}
      draggable
      data-queue-position={position}
      onDragStart={(event) => {
        onStart(position);
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(queueDrag, String(position));
      }}
      onDragEnd={onEnd}
      onDrop={(event) => {
        event.stopPropagation();
        onDrop(event, position);
      }}
      onDoubleClick={() => jump(position)}
    >
      <GripVertical className={styles.muGrip} />
      <button
        type="button"
        className={styles.muQueueJump}
        onClick={() => jump(position)}
        aria-label={`播放 ${track?.title ?? "歌曲"}`}
      >
        <Cover id={track?.coverId} name={track?.album || track?.title || ""} />
        <span>
          <strong>{track?.title ?? "不可用的歌曲"}</strong>
          <small>{track ? artistLine(track) : ""}</small>
        </span>
      </button>
      <em>{formatDuration(track?.durationMs)}</em>
      <button
        type="button"
        className={`${styles.muIconButton} ${styles.small}`}
        aria-label={`从队列移除 ${track?.title ?? "歌曲"}`}
        data-queue-remove=""
        onClick={(event) => remove(position, event.currentTarget)}
      >
        <X />
      </button>
    </div>
  );
});

// QueuePanel lists what is playing and what plays next. Rows can be dragged
// into a new order, and songs dragged in from a list join the end.
export function QueuePanel({ onClose }: { onClose: () => void }) {
  const music = useMusic();
  const { player, index } = music;
  const [hover, setHover] = useState<QueueHover>();
  const { queue, index: currentIndex, move, enqueue, remove, jump, queueTraversal } = player;
  const drag = useRef<QueueDragSource>(undefined);
  const renderedQueue = useRef({ queue, currentIndex });
  useLayoutEffect(() => {
    renderedQueue.current = { queue, currentIndex };
  }, [queue, currentIndex]);
  const panel = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const retiring = useRef<{
    button: HTMLButtonElement;
    position?: number;
    expected: string[];
    currentIndex: number;
  }>(undefined);
  const [retirement, setRetirement] = useState(0);
  const removeWithFocus = useCallback(
    (position: number, button: HTMLButtonElement) => {
      if (button === button.ownerDocument.activeElement) {
        const { queue, currentIndex } = renderedQueue.current;
        retiring.current = { button, position, expected: queue.filter((_, i) => i !== position), currentIndex };
        setRetirement((value) => value + 1);
      }
      remove(position);
    },
    [remove],
  );
  const clearUpcoming = (event: MouseEvent<HTMLButtonElement>) => {
    const button = event.currentTarget;
    if (button === button.ownerDocument.activeElement) {
      retiring.current = { button, expected: queue.slice(0, currentIndex + 1), currentIndex };
      setRetirement((value) => value + 1);
    }
    player.clearUpcoming();
  };
  useLayoutEffect(() => {
    const action = retiring.current;
    if (!action) return;
    retiring.current = undefined;
    const { button, position, expected } = action;
    if (
      button.isConnected ||
      button.ownerDocument.activeElement !== button.ownerDocument.body ||
      currentIndex !== action.currentIndex ||
      queue.length !== expected.length ||
      !queue.every((id, i) => id === expected[i])
    )
      return;
    const buttons = panel.current?.querySelectorAll<HTMLButtonElement>("[data-queue-remove]");
    const neighbor =
      position === undefined ? undefined : buttons?.[Math.min(position - currentIndex - 1, buttons.length - 1)];
    (neighbor ?? close.current)?.focus({ preventScroll: true });
  }, [currentIndex, queue, retirement]);
  const liveSource = useCallback(
    (source: QueueDragSource | undefined) =>
      source?.queue === queue && source.traversal === queueTraversal && source.from > currentIndex,
    [queue, queueTraversal, currentIndex],
  );
  const target = hover === "append" ? hover : hover && liveSource(hover.source) ? hover.at : undefined;
  const onTarget = useCallback(
    (event: DragEvent) => {
      const internal = Array.from(event.dataTransfer.types).includes(queueDrag);
      if (!internal && !carriesTracks(event.dataTransfer)) return;
      const row = event.target instanceof Element ? event.target.closest("[data-queue-position]") : null;
      const position =
        row instanceof HTMLElement && event.currentTarget.contains(row) ? Number(row.dataset.queuePosition) : NaN;
      const isUpcoming = Number.isInteger(position) && position > currentIndex && position < queue.length;
      if (isUpcoming) event.stopPropagation();
      if (!internal) {
        event.preventDefault();
        setHover("append");
        return;
      }
      const source = drag.current;
      if (!source || !liveSource(source)) {
        setHover(undefined);
        return;
      }
      event.preventDefault();
      const at = isUpcoming ? position : "tail";
      setHover((old) => (old !== "append" && old?.source === source && old.at === at ? old : { source, at }));
    },
    [liveSource, currentIndex, queue.length],
  );
  const onStart = useCallback(
    (from: number) => {
      drag.current = { from, queue, traversal: queueTraversal };
    },
    [queue, queueTraversal],
  );
  const onEnd = useCallback(() => {
    drag.current = undefined;
    setHover(undefined);
  }, []);
  const upcoming = useMemo(() => {
    const start = currentIndex + 1;
    return queue.slice(start).map((id, offset) => ({
      id,
      position: start + offset,
      track: index.byId.get(id),
    }));
  }, [queue, currentIndex, index.byId]);
  const current = player.current;

  const onDrop = useCallback(
    (event: DragEvent, at?: number) => {
      event.preventDefault();
      const from = event.dataTransfer.getData(queueDrag);
      const source = drag.current;
      onEnd();
      if (from !== "") {
        if (at !== undefined && source && source.from === Number(from)) {
          move(source.from, at, source.queue, source.traversal);
        }
        return;
      }
      const payload = readDrag(event.dataTransfer);
      if (payload) enqueue(payload.ids);
    },
    [move, enqueue, onEnd],
  );

  // Volume and mute change the player, not the upcoming rows or their actions.
  const rows = useMemo(
    () =>
      upcoming.map(({ id, position, track }) => (
        <QueueRow
          key={`${id}:${position}`}
          position={position}
          track={track}
          target={target === position}
          onStart={onStart}
          onEnd={onEnd}
          onDrop={onDrop}
          jump={jump}
          remove={removeWithFocus}
        />
      )),
    [upcoming, target, onStart, onEnd, onDrop, jump, removeWithFocus],
  );

  return (
    <aside
      ref={panel}
      className={`${styles.muQueue}${target === "tail" || target === "append" ? ` ${styles.drop}` : ""}`}
      aria-label="播放队列"
      onDragOver={onTarget}
      onDragLeave={(event) => {
        const related = event.relatedTarget;
        if (!(related instanceof Node) || !event.currentTarget.contains(related)) setHover(undefined);
      }}
      onDrop={(event) => onDrop(event, upcoming.length ? player.queue.length : undefined)}
    >
      <header>
        <div>
          <h2>播放队列</h2>
          <small>{player.queue.length ? `${player.queue.length} 首` : "空"}</small>
        </div>
        {upcoming.length > 0 && (
          <button type="button" className={styles.muTextButton} onClick={clearUpcoming}>
            清空接下来
          </button>
        )}
        <button type="button" className={styles.muIconButton} aria-label="关闭播放队列" ref={close} onClick={onClose}>
          <X />
        </button>
      </header>
      <div className={styles.muQueueList}>
        {player.index >= 0 && player.index < player.queue.length && (
          <>
            <h3>{current ? "正在播放" : "当前歌曲"}</h3>
            <div className={`${styles.muQueueItem} ${styles.current}`}>
              <Cover id={current?.coverId} name={current?.album || current?.title || ""} />
              <span>
                <strong>{current?.title ?? "当前歌曲暂未在曲库中"}</strong>
                <small>
                  {current ? artistLine(current) : player.playing && player.canPlayCurrent ? "音频仍在播放" : ""}
                </small>
              </span>
              <Equalizer paused={!player.playing || (!current && !player.canPlayCurrent)} />
            </div>
          </>
        )}
        {upcoming.length > 0 && <h3>接下来播放</h3>}
        {rows}
        {!player.queue.length && (
          <div className={styles.muQueueEmpty}>
            <ListMusic />
            <p>队列是空的</p>
            <small>双击歌曲开始播放，或把歌曲拖到这里。</small>
          </div>
        )}
      </div>
    </aside>
  );
}

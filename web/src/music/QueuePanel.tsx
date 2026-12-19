import { GripVertical, ListMusic, X } from "lucide-react";
import { DragEvent, memo, useCallback, useMemo, useRef, useState } from "react";

import type { Track } from "./api";
import { Cover, carriesTracks, Equalizer, readDrag, useMusic } from "./context";
import { artistLine, formatDuration } from "./library";
import styles from "./music.module.css";

const queueDrag = "application/x-anas-music-queue";

const accepts = (event: DragEvent) =>
  carriesTracks(event.dataTransfer) || Array.from(event.dataTransfer.types).includes(queueDrag);

const QueueRow = memo(function QueueRow({
  position,
  track,
  target,
  onStart,
  onEnd,
  onTarget,
  onDrop,
  jump,
  remove,
}: {
  position: number;
  track?: Track;
  target: boolean;
  onStart: (position: number) => void;
  onEnd: () => void;
  onTarget: (position: number) => void;
  onDrop: (event: DragEvent, position: number) => void;
  jump: (position: number) => void;
  remove: (position: number) => void;
}) {
  return (
    <div
      className={`${styles.muQueueItem}${target ? ` ${styles.dropBefore}` : ""}`}
      draggable
      onDragStart={(event) => {
        onStart(position);
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(queueDrag, String(position));
      }}
      onDragEnd={onEnd}
      onDragOver={(event) => {
        if (accepts(event)) {
          event.preventDefault();
          event.stopPropagation();
          onTarget(position);
        }
      }}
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
        onClick={() => remove(position)}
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
  const [dropAt, setDropAt] = useState<number>();
  const [over, setOver] = useState(false);
  const { queue, index: currentIndex, move, enqueue, queueTraversal } = player;
  const drag = useRef<{ from: number; queue: string[]; traversal: number } | undefined>(undefined);
  const onStart = useCallback(
    (from: number) => {
      drag.current = { from, queue, traversal: queueTraversal };
    },
    [queue, queueTraversal],
  );
  const onEnd = useCallback(() => {
    drag.current = undefined;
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
      setDropAt(undefined);
      setOver(false);
      const from = event.dataTransfer.getData(queueDrag);
      if (from !== "") {
        const source = drag.current;
        onEnd();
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

  return (
    <aside
      className={`${styles.muQueue}${over ? ` ${styles.drop}` : ""}`}
      aria-label="播放队列"
      onDragOver={(event) => {
        if (accepts(event)) {
          event.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setOver(false);
      }}
      onDrop={(event) => onDrop(event, upcoming.length ? player.queue.length : undefined)}
    >
      <header>
        <div>
          <h2>播放队列</h2>
          <small>{player.queue.length ? `${player.queue.length} 首` : "空"}</small>
        </div>
        {upcoming.length > 0 && (
          <button type="button" className={styles.muTextButton} onClick={player.clearUpcoming}>
            清空接下来
          </button>
        )}
        <button type="button" className={styles.muIconButton} aria-label="关闭播放队列" onClick={onClose}>
          <X />
        </button>
      </header>
      <div className={styles.muQueueList}>
        {current && (
          <>
            <h3>正在播放</h3>
            <div className={`${styles.muQueueItem} ${styles.current}`}>
              <Cover id={current.coverId} name={current.album || current.title} />
              <span>
                <strong>{current.title}</strong>
                <small>{artistLine(current)}</small>
              </span>
              <Equalizer paused={!player.playing} />
            </div>
          </>
        )}
        {upcoming.length > 0 && <h3>接下来播放</h3>}
        {upcoming.map(({ id, position, track }) => (
          <QueueRow
            key={`${id}:${position}`}
            position={position}
            track={track}
            target={dropAt === position}
            onStart={onStart}
            onEnd={onEnd}
            onTarget={setDropAt}
            onDrop={onDrop}
            jump={player.jump}
            remove={player.remove}
          />
        ))}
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

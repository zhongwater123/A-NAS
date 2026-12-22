import { Clapperboard, Minus, Music2, Plus, Redo2, Undo2 } from "lucide-react";
import { type PointerEvent, useLayoutEffect, useRef, useState } from "react";

import type { Shot, Timeline } from "../../api/client";
import { useCut, useCutStore } from "../../app/cutStore";
import { useEditor } from "../../app/editor";
import { useSongStructure } from "../../app/features";
import { frameURL } from "../../app/media";
import { usePlayer, usePlayerView } from "../../app/player";
import { filmClock } from "../../lib/time";
import { ActionButton } from "../../ui/ActionButton";
import { messages as m } from "../../ui/messages";
import { numberOfShot as num, filmText as t } from "../../ui/messages/refine";
import s from "./refine.module.css";
import type { TrackDrag } from "./useTrackDrag";

export function zoomOffset(width: number, left: number, position: number, before: number, after: number) {
  const x = width * position * before - left;
  const anchor = x >= 0 && x <= width ? x : width / 2;
  return Math.min(width * (after - 1), Math.max(0, ((left + anchor) * after) / before - anchor));
}

export function Composition({
  workId,
  timeline,
  current,
  drag,
}: {
  workId: string;
  timeline: Timeline;
  current: Shot;
  drag: TrackDrag;
}) {
  const store = useCutStore();
  const editor = useEditor(workId);
  const player = usePlayer(workId);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(720);
  const scroll = useRef<HTMLDivElement>(null);
  const { row } = drag;
  const { duration, shots } = timeline;
  const prior = useRef(1);
  const beforeZoom = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const box = scroll.current;
    if (!box) return;
    // The browser may clamp scrollLeft before ResizeObserver fires.
    // Remember the visible time range independent of the old pixel width.
    let measured = 0;
    let offset = 0;
    const remember = () => {
      if (measured && box.clientWidth === measured) offset = box.scrollLeft / measured;
    };
    const measure = () => {
      const width = box.clientWidth;
      if (width <= 0) return;
      if (measured && measured !== width) box.scrollLeft = offset * width;
      measured = width;
      remember();
      setWidth(width);
    };
    measure();
    const pan = (event: WheelEvent) => {
      if (!event.shiftKey || event.ctrlKey || event.deltaX || !event.deltaY || box.scrollWidth <= box.clientWidth)
        return;
      event.preventDefault();
      box.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? box.clientWidth : 1);
    };
    box.addEventListener("wheel", pan, { passive: false });
    box.addEventListener("scroll", remember);
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => {
      box.removeEventListener("wheel", pan);
      box.removeEventListener("scroll", remember);
      observer.disconnect();
    };
  }, [scroll]);
  useLayoutEffect(() => {
    const box = scroll.current;
    if (!box) return;
    box.scrollLeft = zoomOffset(
      box.clientWidth,
      beforeZoom.current ?? box.scrollLeft,
      store.get().playhead / duration,
      prior.current,
      zoom,
    );
    beforeZoom.current = undefined;
    prior.current = zoom;
  }, [zoom, duration, store, scroll]);
  const adjust = (to: number) => {
    // The browser clamps scrollLeft as soon as the strip becomes narrower.
    // Anchor to the time visible before that layout change.
    beforeZoom.current = scroll.current?.scrollLeft;
    setZoom(Math.max(1, Math.min(5, Number(to.toFixed(1)))));
  };
  const interval = Math.max(1, Math.ceil((duration * 60) / (zoom * width)));
  const seek = (event: PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (!box.width) return;
    const pos = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    store.set({ playhead: pos * duration, trial: undefined });
  };
  const pressed = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    player.pause();
    store.set({ dragging: true });
    seek(event);
  };
  const release = () => store.set({ dragging: false });
  return (
    <section aria-label={m.shotTrack} className={s.timeline}>
      <div className={s.bar}>
        <ActionButton title={m.undo} disabled={!editor.canUndo} onClick={() => void editor.undo()}>
          <Undo2 />
        </ActionButton>
        <ActionButton title={m.redo} disabled={!editor.canRedo} onClick={() => void editor.redo()}>
          <Redo2 />
        </ActionButton>
        <strong>
          <span>{m.shots} </span>
          {num(current.slot)} / {num(shots.length)}
        </strong>
        <button type="button" aria-label={t.zoomOut} disabled={zoom <= 1} onClick={() => adjust(zoom - 1)}>
          <Minus />
        </button>
        <input
          type="range"
          min={1}
          max={5}
          step={0.1}
          aria-label={t.zoom}
          aria-valuetext={`${zoom}×`}
          value={zoom}
          onChange={(e) => adjust(e.target.valueAsNumber)}
        />
        <button type="button" aria-label={t.zoomIn} disabled={zoom >= 5} onClick={() => adjust(zoom + 1)}>
          <Plus />
        </button>
        <span>{zoom}×</span>
      </div>
      <div className={s.rows}>
        <div className={s.icons}>
          <Clapperboard />
          <Music2 />
        </div>
        <div className={s.scroll} ref={scroll} data-track-scroll>
          <div
            className={s.strip}
            style={{ width: `${zoom * 100}%` }}
            onPointerDown={pressed}
            onPointerMove={(e) => {
              if (e.currentTarget.hasPointerCapture?.(e.pointerId)) seek(e);
            }}
            onPointerUp={release}
            onPointerCancel={release}
            onLostPointerCapture={release}
          >
            <div className={s.ruler} style={{ backgroundSize: `${(100 * interval) / (10 * duration)}% 5px` }}>
              {Array.from(
                { length: Math.max(1, Math.ceil((duration - (72 * duration) / (width * zoom)) / interval)) },
                (_, i) => i * interval,
              ).map((at) => (
                <span key={at} style={{ left: `${(100 * at) / duration}%` }}>
                  {filmClock(at)}
                </span>
              ))}
              <span>{filmClock(duration)}</span>
            </div>
            <div className={s.shots} ref={row}>
              {shots.map((shot) => (
                <button
                  type="button"
                  key={shot.slot}
                  aria-label={m.shot(shot.slot)}
                  aria-pressed={current.slot === shot.slot}
                  style={{ width: `${(100 * (shot.end - shot.start)) / duration}%` }}
                  onPointerDown={(event) => drag.begin(event, { slot: shot.slot })}
                  onClick={(event) => {
                    if (drag.ignoreClick(event)) return;
                    const box = event.currentTarget.getBoundingClientRect();
                    const ratio =
                      event.detail && box.width ? Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)) : 0;
                    player.pause();
                    store.set({ playhead: shot.start + ratio * (shot.end - shot.start), trial: undefined });
                  }}
                >
                  <img alt="" draggable={false} src={frameURL(workId, shot.assetId, shot.from)} />
                  {zoom > 1 && (
                    <i
                      className={s.tiles}
                      aria-hidden="true"
                      style={{ backgroundImage: `url("${frameURL(workId, shot.assetId, shot.from)}")` }}
                    />
                  )}
                  {((shot.end - shot.start) * width * zoom) / duration > 32 && <span>{num(shot.slot)}</span>}
                </button>
              ))}
            </div>
            <Wave workId={workId} duration={duration} pixels={width * zoom} viewport={width} />
            <Cursor duration={duration} />
          </div>
        </div>
      </div>
    </section>
  );
}

function Cursor({ duration }: { duration: number }) {
  const at = useCut((state) => state.playhead);
  const ref = useRef<HTMLDivElement>(null);
  const { playing } = usePlayerView();
  useLayoutEffect(() => {
    const cursor = ref.current;
    const box = cursor?.parentElement?.parentElement;
    if (!cursor || !box || !box.clientWidth) return;
    const x = cursor.offsetLeft - box.scrollLeft;
    if (x < 0 || x > box.clientWidth - 1) box.scrollLeft = cursor.offsetLeft - box.clientWidth * (playing ? 0.25 : 0.5);
  }, [at, playing]);
  return (
    <div className={s.cursor} ref={ref} style={{ left: `clamp(1px,${(at * 100) / duration}%,calc(100% - 1px))` }} />
  );
}

function Wave({
  workId,
  duration,
  pixels,
  viewport,
}: {
  workId: string;
  duration: number;
  pixels: number;
  viewport: number;
}) {
  const song = useSongStructure(workId);
  const failed = useCut((state) => state.audioFailed);
  const player = usePlayer(workId);
  const energy = song.data?.energy;
  const step = song.data?.energyStep ?? duration / (energy?.length || 1);
  const bars = Math.max(1, Math.floor(pixels / 4));
  const retry = () => {
    if (failed) player.retryAudio();
    else void song.refetch();
  };
  return (
    <div className={s.wave} role="group" aria-label={t.wave}>
      {failed || !energy?.length ? (
        <span style={{ width: viewport }}>
          {song.isFetching && !failed ? (
            t.waveLoading
          ) : (
            <>
              {failed ? t.audio : t.waveFailed}
              <button type="button" disabled={!failed && song.isFetching} onClick={retry}>
                {m.retry}
              </button>
            </>
          )}
        </span>
      ) : (
        <svg aria-hidden="true" viewBox={`0 0 ${bars} 100`} preserveAspectRatio="none">
          <path
            d={Array.from({ length: bars }, (_, i) => {
              const x = (((i + 0.5) / bars) * duration) / step;
              const k = Math.min(energy.length - 1, Math.floor(x));
              const n = energy[k] + ((energy[k + 1] ?? energy[k]) - energy[k]) * (x - k);
              return `M${i + 0.5} ${50 - n * 48}v${n * 96}`;
            }).join("")}
            stroke="currentColor"
            strokeWidth=".62"
          />
        </svg>
      )}
    </div>
  );
}

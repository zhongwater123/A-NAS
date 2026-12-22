import { ChevronLeft, ChevronRight, Maximize, Pause, Play, Volume2, VolumeX } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { Project, Shot, Timeline } from "../../api/client";
import { type Trial, useCut, useCutStore } from "../../app/cutStore";
import { proxyURL } from "../../app/media";
import { SLOWEST, usePlayer, usePlayerMedia, usePlayerView } from "../../app/player";
import { filmClock, filmPosition } from "../../lib/time";
import { messages as m } from "../../ui/messages";
import { filmText as t } from "../../ui/messages/refine";
import { useToast } from "../../ui/Toast";
import p from "./player.module.css";
import s from "./refine.module.css";

export function Viewer({
  work,
  timeline,
  current,
  toggleRef,
}: {
  work: Project;
  timeline: Timeline;
  current: Shot;
  toggleRef: RefObject<() => void>;
}) {
  const store = useCutStore();
  const { audio, pictures, still } = usePlayerMedia(work.id);
  const player = usePlayer(work.id);
  const view = usePlayerView();
  const [muted, setMuted] = useState(false);
  const trial = useCut((state) => state.trial);
  // Keep the decoded video mounted while a different source is loading.
  // Restoring the previous choice must work even when the network is down.
  const decoded = useCut((state) => state.loadedTrial);
  const previews = trial ? (decoded && decoded.assetId !== trial.assetId ? [decoded, trial] : [trial]) : [];
  const [trialPlaying, setTrialPlaying] = useState(false);
  const preview = useRef<() => void>(() => {});
  const screen = useRef<HTMLDivElement>(null);
  const playing = trial ? trialPlaying : view.playing;
  const index = current.slot - 1;
  const jump = (i: number) => {
    player.pause();
    store.set({ playhead: timeline.shots[i].start, trial: undefined });
  };
  useLayoutEffect(() => {
    toggleRef.current = trial ? () => preview.current() : player.toggle;
  }, [toggleRef, trial, player.toggle]);
  const label = playing ? m.pause : m.play;
  return (
    <section className={s.viewer} aria-label={m.player}>
      <div className={`${p.stage} ${s.stage}`}>
        <div ref={screen} className={p.screen} data-vertical={work.settings.aspect === "9:16"}>
          {pictures.map((ref, index) => (
            <video
              key={index}
              ref={ref}
              className={p.picture}
              data-front={view.visible === index}
              data-next={view.next === index}
              muted
              playsInline
              preload="auto"
            />
          ))}
          <canvas ref={still} className={p.picture} data-front={view.still} aria-hidden="true" />
          {!view.picture &&
            (view.failed ? (
              <div className={p.loading}>
                {m.pictureFailed}
                <button type="button" onClick={player.retryPicture}>
                  {m.retry}
                </button>
              </div>
            ) : (
              <div className={p.loading}>{m.pictureLoading}</div>
            ))}
          {previews.map((clip) => (
            <Preview
              key={clip.assetId}
              selected={clip === trial}
              trial={clip}
              workId={work.id}
              toggleRef={preview}
              setPlaying={setTrialPlaying}
            />
          ))}
          {(view.picture || trial) && (
            <button type="button" className={s.surface} aria-label={m.player} onClick={() => toggleRef.current()} />
          )}
        </div>
      </div>
      <audio
        ref={audio}
        muted={muted}
        preload="auto"
        onError={() => store.set({ audioFailed: true })}
        onCanPlay={() => store.set({ audioFailed: false })}
      />
      <div role="group" aria-label={m.transport} className={s.controls}>
        <div>
          <Position /> / {filmClock(timeline.duration)}
        </div>
        <div>
          <button type="button" aria-label={t.prev} disabled={index === 0} onClick={() => jump(index - 1)}>
            <ChevronLeft />
          </button>
          <button type="button" title={label} aria-label={label} onClick={() => toggleRef.current()}>
            {playing ? <Pause /> : <Play />}
          </button>
          <button
            type="button"
            aria-label={t.next}
            disabled={index === timeline.shots.length - 1}
            onClick={() => jump(index + 1)}
          >
            <ChevronRight />
          </button>
        </div>
        <div>
          <span>{work.settings.aspect}</span>
          <button type="button" aria-label={t.mute} aria-pressed={muted} onClick={() => setMuted(!muted)}>
            {muted ? <VolumeX /> : <Volume2 />}
          </button>
          <button
            type="button"
            aria-label={m.fullScreen}
            onClick={() => void screen.current?.requestFullscreen?.().catch(() => undefined)}
          >
            <Maximize />
          </button>
        </div>
      </div>
    </section>
  );
}
function Position() {
  const value = useCut((state) => filmPosition(state.playhead));
  return <output aria-label={m.playhead}>{value}</output>;
}

// The candidate uses its own silent media element. The film player stays paused at the same song time.
function Preview({
  selected,
  trial,
  workId,
  toggleRef,
  setPlaying,
}: {
  selected: boolean;
  trial: Trial;
  workId: string;
  toggleRef: RefObject<() => void>;
  setPlaying: (value: boolean) => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const toast = useToast();
  const store = useCutStore();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const element = video.current;
    if (!element || !selected) return;
    let frame = 0,
      active = true,
      running = false;
    const fail = () => {
      if (active && store.get().trial === trial) {
        const previous = store.get().loadedTrial;
        const restore = previous && previous.assetId !== trial.assetId ? { ...previous, autoplay: false } : undefined;
        store.set({ trial: restore, trialPosition: restore?.from });
        toast(t.badTrial);
      }
    };
    const rate = Math.min(1, trial.sourceDuration / trial.duration);
    const stop = () => {
      cancelAnimationFrame(frame);
      element.pause();
      running = false;
      setPlaying(false);
      element.currentTime = trial.from;
      store.set({ trialPosition: trial.from });
    };
    const play = () => {
      if (running) {
        stop();
        return;
      }
      element.currentTime = trial.from;
      running = true;
      setPlaying(true);
      const start = performance.now();
      if (rate >= SLOWEST) {
        element.playbackRate = rate;
        void element.play().catch((e) => {
          if (e.name !== "AbortError") fail();
        });
      }
      const tick = () => {
        if (!active || !running) return;
        const at = rate < SLOWEST ? trial.from + ((performance.now() - start) * rate) / 1000 : element.currentTime;
        if (rate < SLOWEST && !element.seeking) element.currentTime = at;
        if (at >= trial.from + trial.duration * rate || element.ended) {
          stop();
          return;
        }
        store.set({ trialPosition: at });
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    };
    toggleRef.current = play;
    const begin = () => {
      if (!active || store.get().trial !== trial) return;
      store.set({ loadedTrial: trial });
      setShown(true);
      stop();
      if (trial.autoplay) play();
    };
    if (element.readyState >= 2) begin();
    else element.addEventListener("loadeddata", begin, { once: true });
    element.addEventListener("error", fail);
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      element.removeEventListener("loadeddata", begin);
      element.removeEventListener("error", fail);
      element.pause();
      setPlaying(false);
    };
  }, [trial, selected, toggleRef, toast, store, setPlaying]);
  return (
    <video
      className={p.picture}
      ref={video}
      src={proxyURL(workId, trial.assetId)}
      data-front={shown}
      muted
      playsInline
      preload="auto"
    />
  );
}

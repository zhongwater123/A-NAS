// 播放器 (M6-1): the picture as large as the room left allows, the shot
// playing under it, and the transport row. Playing the film is the page's
// player's (app/player.ts); this renders the song and the pictures it
// plays, and the buttons. The picture's frame is 16:9 whatever the work's
// aspect (the user's decision of 12-03, as the prototype draws it); a 9:16
// film shows inside it.
import { Maximize, Pause, Play } from "lucide-react";
import { type ReactNode, type RefObject, useRef, useSyncExternalStore } from "react";

import { useCut } from "../../app/cutStore";
import { useTimeline } from "../../app/features";
import { partName } from "../../app/parts";
import { shotAt, usePlayer, usePlayerMedia, usePlayerView } from "../../app/player";
import { clock, timecode } from "../../lib/time";
import { messages } from "../../ui/messages";
import venus from "../../ui/venus.module.css";
import layout from "../layout.module.css";
import styles from "./player.module.css";

export function Player({ workId, aspect }: { workId: string; aspect: string }) {
  const screen = useRef<HTMLDivElement>(null);
  const { audio, pictures } = usePlayerMedia(workId);
  const view = usePlayerView();
  const { toggle, retryPicture } = usePlayer(workId);
  const length = useTimeline(workId, false).data?.duration ?? 0;
  const playLabel = view.playing ? messages.pause : messages.play;
  return (
    <section className={styles.player} aria-label={messages.player}>
      <div className={styles.stage}>
        <div ref={screen} className={styles.screen}>
          {pictures.map((ref, index) => (
            <video
              key={index}
              ref={ref}
              className={styles.picture}
              data-front={view.front === index}
              data-next={view.next === index}
              muted
              playsInline
              preload="auto"
            />
          ))}
          {!view.picture &&
            (view.failed ? (
              // Ten seconds without a frame (M6-1), or a proxy that could not be
              // made: 重试 loads this shot alone again.
              <div className={styles.loading}>
                <span>{messages.pictureFailed}</span>
                <button type="button" className={styles.retry} onClick={retryPicture}>
                  {messages.retry}
                </button>
              </div>
            ) : (
              <div className={styles.loading}>{messages.pictureLoading}</div>
            ))}
          <PlayingShot workId={workId} />
        </div>
      </div>
      <audio ref={audio} preload="auto" />
      <div className={styles.transport}>
        <button
          type="button"
          className={`${venus.iconButton} ${styles.play}`}
          aria-label={playLabel}
          title={playLabel}
          onClick={toggle}
        >
          {view.playing ? <Pause size={16} /> : <Play size={16} />}
        </button>
        {/* The film's length stays at every width (the prototype's transport row). */}
        <span className={styles.time}>
          <Timecode />
          <span className={styles.length}>{` / ${clock(length)}`}</span>
        </span>
        <span className={styles.spacer} />
        {/* The aspect is plain text: no frame on what cannot be clicked (PRD v0.2). */}
        <span className={`${styles.aspect} ${layout.wideOnly}`}>{aspect}</span>
        <span className={layout.wideOnly}>
          <FullScreen target={screen} />
        </span>
      </div>
    </section>
  );
}

/**
 * MakingStage is the player's place while the film is made or failed (M5):
 * the progress, or the failure, where the picture goes, and the transport
 * row greyed and out of reach, as the prototype's .is-wait .f-transport, so
 * the stage is as large then as once the film is made and nothing moves
 * when it comes. The film's length is the settings' (filmDuration, the
 * span the music is cut to, which the made timeline covers end to end);
 * none when the song has none yet.
 */
export function MakingStage({ aspect, length, children }: { aspect: string; length?: number; children: ReactNode }) {
  return (
    <div className={styles.player}>
      <div className={styles.stage}>{children}</div>
      <div className={styles.transport} data-making inert>
        <button type="button" className={`${venus.iconButton} ${styles.play}`} aria-label={messages.play} disabled>
          <Play size={16} />
        </button>
        <span className={styles.time}>
          {timecode(0)}
          {length !== undefined && <span className={styles.length}>{` / ${clock(length)}`}</span>}
        </span>
        <span className={styles.spacer} />
        <span className={`${styles.aspect} ${layout.wideOnly}`}>{aspect}</span>
        <span className={layout.wideOnly}>
          <button type="button" className={venus.iconButton} aria-label={messages.fullScreen} disabled>
            <Maximize size={16} />
          </button>
        </span>
      </div>
    </div>
  );
}

// Timecode redraws when the tenth of a second shown changes.
function Timecode() {
  const text = useCut((state) => timecode(state.playhead));
  return <output aria-label={messages.playhead}>{text}</output>;
}

// PlayingShot is 段落 · 镜头 N in the picture's lower left, redrawn only
// when the playhead reaches another shot.
function PlayingShot({ workId }: { workId: string }) {
  const timeline = useTimeline(workId, false).data;
  const shot = useCut((state) => shotAt(timeline?.shots, state.playhead));
  if (!shot) return null;
  const part = timeline?.parts.find((p) => p.index === shot.part);
  const name = part && timeline ? partName(part, timeline.parts) : "";
  return <span className={styles.playingShot}>{messages.playingShot(name, shot.slot)}</span>;
}

const onFullScreenChange = (changed: () => void) => {
  document.addEventListener("fullscreenchange", changed);
  return () => document.removeEventListener("fullscreenchange", changed);
};

// FullScreen puts the picture alone over the screen (M6-1: 全屏只放预览),
// the shot playing still in its corner, and takes it back; the transport row
// stays on the page.
function FullScreen({ target }: { target: RefObject<HTMLDivElement | null> }) {
  // Its own full screen only: the window may fill the screen too (全屏, the
  // title bar's). Leaving the preview's from this button goes back to the
  // window's; Esc is the browser's and leaves both.
  const full = useSyncExternalStore(
    onFullScreenChange,
    () => target.current !== null && document.fullscreenElement === target.current,
  );
  const turn = () => {
    const done = full ? document.exitFullscreen() : target.current?.requestFullscreen();
    void done?.catch(() => undefined);
  };
  return (
    <button
      type="button"
      className={venus.iconButton}
      aria-label={messages.fullScreen}
      aria-pressed={full}
      title={messages.fullScreen}
      onClick={turn}
    >
      <Maximize size={16} />
    </button>
  );
}

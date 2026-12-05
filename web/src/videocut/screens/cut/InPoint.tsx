// 调整入点 (M7-2): the whole video the shot comes from as a bar, as long as
// the video is, and an orange window as long as the slot over the part the
// shot plays. Dragging the window, or pressing the bar anywhere, moves where
// the shot starts in its video; let go, the shot is made so (useEditor's
// setInPoint), and the preview plays again from the shot's start. The keys
// move it a second at a time. A video shorter than its slot is slowed to
// fill it: the window fills the bar and does not move (PRD 3.1). An in point
// moved says nothing (PRD A.3, the prototype's moveIn).
import { type KeyboardEvent, type PointerEvent, useRef, useState } from "react";

import type { Shot } from "../../api/client";
import { useEditor } from "../../app/editor";
import { clock } from "../../lib/time";
import { useActionLock } from "../../ui/lock";
import { messages } from "../../ui/messages";
import styles from "./cut.module.css";

const tenths = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

// A key press moves the in point by this many seconds.
const KEY_STEP = 1;

// Where an in point lands: within the video, to the hundredth of a second.
// Rounded down, so the window never ends past the video.
const within = (from: number, latest: number) => Math.floor(Math.min(Math.max(from, 0), latest) * 100) / 100;

export function InPoint({ workId, shot }: { workId: string; shot: Shot }) {
  const editor = useEditor(workId);
  const locked = useActionLock();
  const bar = useRef<HTMLDivElement>(null);
  // The in point while the window is dragged, before it is let go.
  const [draft, setDraft] = useState<number | null>(null);
  const length = shot.end - shot.start;
  const source = shot.sourceDuration;
  const slowed = source < length;
  const latest = Math.max(0, source - length);
  const from = draft ?? shot.from;
  // A video no longer than the slot leaves the window nowhere to go.
  const full = latest <= 0;
  const fixed = locked || full;

  // The window stays where it was let go until the answer comes, then
  // follows the timeline (as it moved, or back, if refused).
  const commit = async (to: number) => {
    if (to === shot.from) return setDraft(null);
    setDraft(to);
    await editor.setInPoint(shot.slot, to);
    setDraft(null);
  };

  // The time in the video under a point of the bar.
  const timeAt = (x: number) => {
    const box = bar.current?.getBoundingClientRect();
    return box && box.width > 0 ? ((x - box.left) / box.width) * source : 0;
  };

  const press = (event: PointerEvent<HTMLDivElement>) => {
    if (fixed || event.button !== 0) return;
    event.preventDefault();
    const at = timeAt(event.clientX);
    // Held by the window, it keeps its hold; a press elsewhere centres the window on it.
    const hold = at >= shot.from && at <= shot.from + length ? at - shot.from : length / 2;
    const element = event.currentTarget;
    element.setPointerCapture?.(event.pointerId);
    let to = within(at - hold, latest);
    setDraft(to);
    const move = (moved: globalThis.PointerEvent) => {
      to = within(timeAt(moved.clientX) - hold, latest);
      setDraft(to);
    };
    const end = () => {
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerup", end);
      element.removeEventListener("pointercancel", cancel);
      void commit(to);
    };
    const cancel = () => {
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerup", end);
      element.removeEventListener("pointercancel", cancel);
      setDraft(null);
    };
    element.addEventListener("pointermove", move);
    element.addEventListener("pointerup", end);
    element.addEventListener("pointercancel", cancel);
  };

  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if (fixed) return;
    const to = {
      ArrowLeft: shot.from - KEY_STEP,
      ArrowDown: shot.from - KEY_STEP,
      ArrowRight: shot.from + KEY_STEP,
      ArrowUp: shot.from + KEY_STEP,
      Home: 0,
      End: latest,
    }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    void commit(within(to, latest));
  };

  const share = (seconds: number) => `${source > 0 ? (seconds / source) * 100 : 0}%`;
  return (
    <section className={styles.inPoint} aria-label={messages.inPoint}>
      <p className={styles.inPointHead}>
        <span>{messages.inPoint}</span>
        <span>{slowed ? messages.sourceSlowed(tenths.format(source)) : messages.sourceLength(clock(source))}</span>
      </p>
      <div
        ref={bar}
        className={styles.inPointBar}
        role="slider"
        tabIndex={fixed ? -1 : 0}
        aria-label={messages.inPoint}
        aria-valuemin={0}
        aria-valuemax={latest}
        aria-valuenow={from}
        aria-valuetext={clock(from)}
        aria-disabled={fixed}
        data-fixed={fixed}
        onPointerDown={press}
        onKeyDown={key}
      >
        <span
          className={styles.inPointWindow}
          style={full ? { left: 0, width: "100%" } : { left: share(from), width: share(length) }}
        />
      </div>
    </section>
  );
}

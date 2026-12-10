// 调整入点 (M7-2): the whole video the shot comes from as a bar, as long as
// the video is, and an orange window as long as the slot over the part the
// shot plays. Dragging the window, or pressing the bar anywhere, moves where
// the shot starts in its video; let go, the shot is made so (useEditor's
// setInPoint), and the preview plays again from the shot's start. A press on
// the window let go without moving changes nothing. The keys move it a tenth
// of a second, with Shift or PageUp/PageDown a second; Home and End go to
// the ends. Keys pressed one after another make one edit, sent once they
// pause for KEY_SETTLE, and keys pressed while it is answered move on from
// there (#952 P2-5: five presses moved 0.2 s in two edits, the bar being
// greyed, and its keys ignored, while each was answered). A video shorter than its slot is slowed to fill it: the window
// fills the bar and does not move (PRD 3.1). An in point moved says nothing
// (PRD A.3, the prototype's moveIn).
//
// The bar is radix's Slider with the window as its thumb: the thumb is kept
// within the track, its centre moving by the track less its own width, so a
// window as wide as the slot starts at from / source of the bar.
import { useQueryClient } from "@tanstack/react-query";
import { Slider } from "radix-ui";
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import type { Shot, Timeline } from "../../api/client";
import { useCutStore } from "../../app/cutStore";
import { useEditor } from "../../app/editor";
import { keys } from "../../app/works";
import { clock, timecode } from "../../lib/time";
import { useActionLock } from "../../ui/lock";
import { messages } from "../../ui/messages";
import styles from "./cut.module.css";

const tenths = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

// Where a drag or a key lands, in seconds; Shift or PageUp/PageDown take ten.
const STEP = 0.1;

// How far, in CSS pixels, a pressed pointer goes before it drags. radix takes
// the in point from where the pointer is on the whole bar, so the first move
// of a press on the window would put the window under it by that rule: a
// hand's tremor or a touchpad tap, even a move to the same point, would move
// the in point by up to the slot and commit it (#925 review).
const DEAD_ZONE = 3;

// How long the keys rest before their move is sent: well within the second
// the preview has to follow an in point (spec 验收).
export const KEY_SETTLE = 300;

// The moves of the keys radix's slider has, in steps. The keys are taken
// here, not by radix: their moves wait for the keys to rest, and go on while
// this bar's own move is answered, when radix ignores keys (the bar is
// greyed).
const KEY_STEPS: Record<string, number> = {
  ArrowRight: 1,
  ArrowUp: 1,
  ArrowLeft: -1,
  ArrowDown: -1,
  PageUp: 10,
  PageDown: -10,
};

export function InPoint({ workId, shot }: { workId: string; shot: Shot }) {
  const editor = useEditor(workId);
  const store = useCutStore();
  const client = useQueryClient();
  const locked = useActionLock();
  // The in point while the window is dragged, before it is let go, or
  // where the keys left it, before it is sent; of the slot it was made on,
  // so that another shot shown meanwhile does not take it.
  const [kept, setKept] = useState<{ slot: number; to: number } | null>(null);
  const draft = kept?.slot === shot.slot ? kept.to : null;
  const setDraft = (to: number | null) => setKept(to === null ? null : { slot: shot.slot, to });
  // Where the pointer was pressed, until it is let go, and whether it has
  // gone past the dead zone since.
  const press = useRef<{ x: number; dragging: boolean } | null>(null);
  const length = shot.end - shot.start;
  const source = shot.sourceDuration;
  const slowed = source < length;
  const latest = Math.max(0, source - length);
  const from = draft ?? shot.from;
  // A video no longer than the slot leaves the window nowhere to go.
  const full = latest <= 0;

  // The keys' move not yet sent, of the slot and the beat it was made on;
  // whether a move of the keys is being answered.
  const pending = useRef<{ slot: number; beat: string; to: number } | null>(null);
  const sending = useRef(false);
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined);

  // send makes the keys' move the shot's; keys pressed meanwhile are sent
  // once they rest in turn. The window stays where the keys left it until
  // then, and follows the timeline after the last.
  const send = async () => {
    clearTimeout(settle.current);
    const move = pending.current;
    if (!move || sending.current) return;
    // Another edit begun while the keys rested (删除, 撤销): the move waits
    // for it, not to be sent on the revision it changes (#980 review).
    if (store.get().busy) {
      settle.current = setTimeout(() => void send(), KEY_SETTLE);
      return;
    }
    pending.current = null;
    // The slot shows other footage by then (删除 filled it, 替换, 撤销): the
    // in point was of the beat that was there, so it goes (#980 review).
    const now = client.getQueryData<Timeline>(keys.timeline(workId))?.shots.find((s) => s.slot === move.slot);
    if (now?.beat !== move.beat) {
      setKept((kept) => (kept?.slot === move.slot ? null : kept));
      return;
    }
    sending.current = true;
    await editor.setInPoint(move.slot, move.to);
    sending.current = false;
    if (pending.current) settle.current = setTimeout(() => void send(), KEY_SETTLE);
    // The window follows the timeline again, unless another shot's is
    // being moved by then.
    else setKept((now) => (now?.slot === move.slot ? null : now));
  };
  const keep = (to: number) => {
    setDraft(to);
    pending.current = { slot: shot.slot, beat: shot.beat, to };
    clearTimeout(settle.current);
    settle.current = setTimeout(() => void send(), KEY_SETTLE);
  };
  // A move left unsent when another shot is shown, or the panel goes, is
  // sent then, to the shot it was made on.
  const flush = useEffectEvent(() => void send());
  useEffect(() => () => flush(), [shot.slot]);

  // The window stays where it was let go until the answer comes, then
  // follows the timeline (as it moved, or back, if refused). The slider
  // commits only a value other than the one it was pressed at.
  const commit = async ([to]: number[]) => {
    pending.current = null;
    clearTimeout(settle.current);
    setDraft(to);
    const { slot } = shot;
    await editor.setInPoint(slot, to);
    // Only this shot's: another's may be moved by then (#980 review).
    setKept((now) => (now?.slot === slot ? null : now));
  };

  // A key moves the window from where it is, as radix would; preventDefault
  // keeps radix's own handler from moving it too. Not while another edit is
  // answered: the bar is greyed.
  const keyDown = (event: KeyboardEvent) => {
    if (locked && !sending.current) return;
    const steps = KEY_STEPS[event.key];
    const by = steps === undefined ? undefined : steps * STEP * (event.shiftKey && Math.abs(steps) === 1 ? 10 : 1);
    const to = event.key === "Home" ? 0 : event.key === "End" ? latest : by === undefined ? undefined : from + by;
    if (to === undefined) return;
    event.preventDefault();
    // Snapped to the tenths, then kept within the bar, as radix does; a key
    // at the end moves nothing.
    const next = Math.min(latest, Math.max(0, Number((Math.round(to / STEP) * STEP).toFixed(1))));
    if (next !== from) keep(next);
  };

  // radix moves the thumb for any button: only the main one moves it here
  // (a right press opens the menu). A press while an edit is answered is
  // radix's to ignore and not one to be let go.
  const pressed = (event: PointerEvent) => {
    if (event.button !== 0) return event.preventDefault();
    if (!locked) press.current = { x: event.clientX, dragging: false };
  };
  // A move inside the dead zone is not radix's to hear: preventDefault stops
  // its composed handler.
  const moved = (event: PointerEvent) => {
    const at = press.current;
    if (!at || at.dragging) return;
    if (Math.abs(event.clientX - at.x) < DEAD_ZONE) event.preventDefault();
    else at.dragging = true;
  };
  // A let-go that commits sets the draft again after this; one that does
  // not (back where it was pressed) leaves the timeline's. Only a press that
  // began here: a click on the locked bar leaves the window where it was let
  // go until the edit is answered.
  const released = () => {
    if (!press.current) return;
    press.current = null;
    setDraft(null);
  };

  return (
    <section className={styles.inPoint} aria-label={messages.inPoint}>
      <p className={styles.inPointHead}>
        <span>{messages.inPoint}</span>
        <span>{slowed ? messages.sourceSlowed(tenths.format(source)) : messages.sourceLength(clock(source))}</span>
      </p>
      {full ? (
        <div className={styles.inPointBar} data-full>
          <span className={styles.inPointWindow} style={{ "--share": 1 } as CSSProperties} />
        </div>
      ) : (
        <Slider.Root
          className={styles.inPointBar}
          min={0}
          max={latest}
          step={STEP}
          value={[from]}
          disabled={locked}
          onValueChange={([to]) => setDraft(to)}
          onValueCommit={(value) => void commit(value)}
          onKeyDown={keyDown}
          onPointerDown={pressed}
          onPointerMove={moved}
          onPointerUp={released}
          onPointerCancel={released}
        >
          <Slider.Thumb
            className={styles.inPointWindow}
            style={{ "--share": length / source } as CSSProperties}
            aria-label={messages.inPoint}
            aria-valuetext={timecode(from)}
            aria-disabled={locked || undefined}
            // radix drops a disabled thumb's tabindex: kept focusable, the
            // focus stays on it while the edit a key sent is answered.
            tabIndex={locked ? -1 : 0}
          />
        </Slider.Root>
      )}
    </section>
  );
}

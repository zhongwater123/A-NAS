import { type MouseEvent, type PointerEvent as ReactPointerEvent, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

import type { Shot, Timeline } from "../../api/client";
import { useCutStore } from "../../app/cutStore";
import { useEditor } from "../../app/editor";
import { usePlayer } from "../../app/player";
import { numberOfShot, filmText as t } from "../../ui/messages/refine";
import s from "./refine.module.css";

type Source = { slot: number } | { replace: (target: Shot) => void };
export type TrackDrag = ReturnType<typeof useTrackDrag>;

// Halfway across the hovered shot the insertion point moves to its far
// edge. Removing the source shifts every subsequent insertion point left.
export function insertionSlot(source: number, target: number, after: boolean) {
  const gap = target + Number(after);
  return gap > source ? gap - 1 : gap;
}

// Pointer capture keeps a drag local to this studio, including when two
// projects are open. No file or asset identifier goes on the OS clipboard.
export function useTrackDrag(workId: string, timeline: Timeline, slot: number) {
  const player = usePlayer(workId);
  const editor = useEditor(workId);
  const store = useCutStore();
  const row = useRef<HTMLDivElement>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const marker = useRef<HTMLDivElement>(null);
  const cancel = useRef<() => void>(undefined);
  const suppress = useRef(false);
  useLayoutEffect(() => () => cancel.current?.(), [workId, timeline.revision, slot]);

  function begin(event: ReactPointerEvent<HTMLButtonElement>, source: Source) {
    const track = row.current;
    const box = track?.closest<HTMLDivElement>("[data-track-scroll]");
    const label = ghost.current;
    const mark = marker.current;
    if (!box || !track || !label || !mark || event.button !== 0 || !event.isPrimary || cancel.current) return;
    suppress.current = false;
    if (editor.locked) return;
    const node = event.currentTarget;
    const { pointerId, clientX, clientY } = event;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    let frame = 0;
    let x = clientX;
    let y = clientY;
    const replacing = "replace" in source;
    const target = () => {
      const view = box.getBoundingClientRect();
      const strip = track.getBoundingClientRect();
      mark.hidden = true;
      if (y < strip.top || y > strip.bottom || x < view.left || x > view.right) return;
      const index = [...track.children].findIndex((shot) => x <= shot.getBoundingClientRect().right);
      const shot = timeline.shots[index];
      if (!shot) return;
      const rect = track.children[index].getBoundingClientRect();
      const after = x >= rect.left + rect.width / 2;
      const edge = after ? rect.right : rect.left;
      const left = replacing ? Math.max(rect.left, view.left) : Math.max(view.left, Math.min(edge - 2, view.right - 4));
      const width = replacing ? Math.min(view.right, rect.right) - left : 4;
      mark.hidden = false;
      mark.dataset.replace = String(replacing);
      Object.assign(mark.style, {
        left: `${left}px`,
        top: `${strip.top}px`,
        width: `${width}px`,
        height: `${strip.height}px`,
      });
      return { shot, after, scrollBy: x < view.left + 23 ? -8 : x > view.right - 23 ? 8 : 0 };
    };
    const scroll = () => {
      frame = 0;
      if (!node.isConnected || node.disabled) return abort();
      const by = target()?.scrollBy;
      if (!by) return;
      const before = box.scrollLeft;
      box.scrollLeft += by;
      if (box.scrollLeft !== before) frame = requestAnimationFrame(scroll);
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      y = e.clientY;
      if (!suppress.current) {
        if (Math.hypot(x - clientX, y - clientY) < 6) return;
        suppress.current = true;
        player.pause();
        const trial = store.get().trial;
        if (trial) store.set({ trial: { ...trial, autoplay: false }, trialPosition: trial.from });
        label.hidden = false;
        label.textContent = replacing ? t.replaceDrag : t.moveDrag(numberOfShot(source.slot));
        const image = node.querySelector("img");
        if (image) label.prepend(image.cloneNode());
      }
      e.preventDefault();
      label.style.left = `${Math.max(0, Math.min(x + 14, innerWidth - label.offsetWidth))}px`;
      label.style.top = `${Math.max(2, y - label.offsetHeight - 14)}px`;
      if (!frame) scroll();
    };
    const abort = () => {
      cancelAnimationFrame(frame);
      controller.abort();
      label.hidden = true;
      mark.hidden = true;
      label.replaceChildren();
      cancel.current = undefined;
    };
    cancel.current = abort;
    node.setPointerCapture?.(pointerId);
    window.addEventListener("pointermove", move, options);
    window.addEventListener(
      "pointerup",
      (e) => {
        if (e.pointerId !== pointerId) return;
        x = e.clientX;
        y = e.clientY;
        const hit = suppress.current && node.isConnected && !node.disabled && target();
        abort();
        if (!hit) return;
        if (replacing) source.replace(hit.shot);
        else {
          const to = insertionSlot(source.slot, hit.shot.slot, hit.after);
          if (source.slot !== to) void editor.moveShot(source.slot, to);
        }
      },
      options,
    );
    const lost = (e: PointerEvent) => {
      if (e.pointerId === pointerId) abort();
    };
    window.addEventListener("pointercancel", lost, options);
    window.addEventListener("lostpointercapture", lost, options);
    // Focus moves from the previous button to this one just after pointerdown.
    // Capture would treat that normal element blur as leaving the browser.
    window.addEventListener("blur", abort, { signal: controller.signal });
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Escape") return;
        suppress.current = true;
        e.preventDefault();
        e.stopImmediatePropagation();
        abort();
      },
      options,
    );
  }
  // Pointer-up still produces a click on the capturing button, even after
  // Escape. Keyboard activation has detail zero and must keep working.
  const ignoreClick = (e: MouseEvent) => suppress.current && e.detail > 0;
  const overlay = createPortal(
    <>
      <div className={s.dragLabel} aria-hidden="true" hidden ref={ghost} />
      <div className={s.dropMark} aria-hidden="true" hidden ref={marker} />
    </>,
    document.body,
  );
  return { row, begin, ignoreClick, overlay };
}

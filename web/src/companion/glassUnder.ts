import { useEffect } from "react";

import { WINDOW_ID } from "../desktop/windowSnapshot";

/**
 * Set on a blurred surface while the companion's box covers part of it. Some graphics drivers (Chromium with
 * Direct3D 11 on Intel) paint a light band down a blurred surface, its full height, in the columns where the
 * companion's transparent video covers it; a surface with this mark drops its blur, and so does everything in it
 * (desktop.module.css). docs/investigations/2026-12-02-companion-light-band-over-blur.md has the evidence.
 */
export const UNDER_COMPANION = "data-under-companion";

/**
 * Marks a blurred surface outside the windows that lies under the companion: the status bar (z-index 70 to her
 * 76) and what drops from it. The rail, the dock, the toasts and the feedback button are above her, so her video
 * does not cover them.
 */
export const GLASS = "data-glass";

/** What may be marked: every app window, and the surfaces marked GLASS. */
const SURFACES = `[${WINDOW_ID}], [${GLASS}]`;

/**
 * The companion's box: dsh-pet's stage, which holds the video and is as large as it. Not the root: the stage is
 * moved down by the padding under her feet (a transform), which the root's box leaves out.
 */
const COMPANION_BOX = ".dsh-pet-root .dsh-pet-stage";
/** What moves her: dsh-pet writes her place on the root's style, and her corner on its class and data. */
const COMPANION = ".dsh-pet-root";

/** Marks the surfaces the box overlaps and clears the mark on the others; with no box, on all of them. */
export function markWindowsUnder(box: DOMRectReadOnly | null, surfaces: Iterable<Element>): void {
  // A box with no size (her stage hidden or collapsed) covers nothing, wherever its corner is.
  const shown = box !== null && box.width > 0 && box.height > 0;
  for (const element of surfaces) {
    const r = element.getBoundingClientRect();
    const covered =
      shown &&
      r.width > 0 &&
      r.height > 0 &&
      box.left < r.right &&
      box.right > r.left &&
      box.top < r.bottom &&
      box.bottom > r.top;
    if (covered && !element.hasAttribute(UNDER_COMPANION)) element.setAttribute(UNDER_COMPANION, "");
    if (!covered && element.hasAttribute(UNDER_COMPANION)) element.removeAttribute(UNDER_COMPANION);
  }
}

/** Whether a change on the page can change what she covers: her own, or a surface's own place, size or presence. */
function moves(record: MutationRecord): boolean {
  const target = record.target;
  if (!(target instanceof Element)) return false;
  if (record.type === "attributes") return target.matches(`${COMPANION}, ${SURFACES}`);
  // A surface's own children come and go (a toast in its stack); a window's content is not the window.
  if (target.matches(`[${GLASS}]`)) return true;
  const placed = (node: Node) =>
    node instanceof Element &&
    (node.matches(`${COMPANION}, ${SURFACES}`) || node.querySelector(`${COMPANION}, ${SURFACES}`) !== null);
  return [...record.addedNodes].some(placed) || [...record.removedNodes].some(placed);
}

/**
 * Keeps the surfaces the companion covers marked while it is shown. It looks again only when she moves, a surface
 * moves, resizes, opens or closes, a window's own opening animation ends, or the page is resized; what changes
 * inside a window (a reply streaming in, a progress bar) is not looked at. Changes within a frame are looked at
 * once, in the next frame.
 */
export function useGlassUnderCompanion(shown: boolean): void {
  useEffect(() => {
    const surfaces = () => document.querySelectorAll(SURFACES);
    if (!shown) {
      markWindowsUnder(null, surfaces());
      return;
    }
    let frame = 0;
    const soon = () => {
      if (frame === 0)
        frame = requestAnimationFrame(() => {
          frame = 0;
          check();
        });
    };
    // A surface outside the windows can grow from its own content (the status bar widens to the left as a transfer
    // shows in it), which no change on the surface itself tells. (Not in jsdom, which has no ResizeObserver.)
    const sized = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(soon);
    const check = () => {
      const all = surfaces();
      for (const element of all) if (element.hasAttribute(GLASS)) sized?.observe(element);
      markWindowsUnder(document.querySelector(COMPANION_BOX)?.getBoundingClientRect() ?? null, all);
    };
    const observer = new MutationObserver((records) => {
      if (records.some(moves)) soon();
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["style", "class", "hidden", "data-corner"],
    });
    window.addEventListener("resize", soon);
    // A window opens, and comes back from the dock, a little smaller and grows to its size in an animation that
    // changes nothing on the page: only a surface's own animation counts, not one inside it.
    const settled = (event: Event) => {
      if (event.target instanceof Element && event.target.matches(SURFACES)) soon();
    };
    document.addEventListener("animationend", settled, true);
    document.addEventListener("transitionend", settled, true);
    check();
    return () => {
      observer.disconnect();
      sized?.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
      window.removeEventListener("resize", soon);
      document.removeEventListener("animationend", settled, true);
      document.removeEventListener("transitionend", settled, true);
      markWindowsUnder(null, surfaces());
    };
  }, [shown]);
}

import { lastPointerWasTouch } from "../lib/touch";

// One click on a desktop icon opens its app, but people used to a desktop
// computer double-click icons. The window opens under the pointer after the
// first click, so the second press of the double click lands in the window:
// it selects the window's text or presses whatever control sits there.
//
// ignoreRestOfClicks drops the rest of the multi-click that opened an app. The
// browser numbers the presses of a multi-click in event.detail, by the
// system's own double-click time and distance, so the next press numbered 1
// starts something new and ends the guard.
const multiClickEvents = ["mousedown", "mouseup", "click", "dblclick"] as const;
// Pointer events come before the mouse events and carry no number, and some
// controls act on them alone, such as 音乐's sliders. A mouse's press within
// a double click's time and distance of the one that opened the app, by
// Windows' defaults 500 ms and 4 px, is taken as its second press: its
// pointerdown goes, and the pointerup of that same press, wherever and
// whenever it comes. A press elsewhere, such as dragging the new window by
// its title, is left alone to its release, even one that ends near the icon.
const doubleClickMs = 500;
const doubleClickPx = 4;

let current: AbortController | undefined;

export function ignoreRestOfClicks(event: { detail: number; clientX: number; clientY: number }) {
  // A key press clicks with detail 0, and a tap never opens anything twice.
  if (event.detail !== 1 || lastPointerWasTouch()) return;
  current?.abort();
  const guard = new AbortController();
  current = guard;
  const { signal } = guard;
  const presses = new AbortController();
  const timer = window.setTimeout(() => presses.abort(), doubleClickMs);
  // AbortSignal.any would join the two signals, but Safari has it only since 17.4.
  signal.addEventListener("abort", () => {
    window.clearTimeout(timer);
    presses.abort();
  });
  const end = () => {
    guard.abort();
    if (current === guard) current = undefined;
  };
  const ignore = (next: MouseEvent) => {
    if (next.detail < 2) {
      end();
      return;
    }
    next.preventDefault();
    next.stopPropagation();
  };
  // Track each dropped press until its own release or cancellation.
  const held = new Set<number>();
  const ignorePress = (next: PointerEvent) => {
    const near =
      Math.abs(next.clientX - event.clientX) <= doubleClickPx &&
      Math.abs(next.clientY - event.clientY) <= doubleClickPx;
    if (next.pointerType !== "mouse" || !near) {
      held.delete(next.pointerId);
      return;
    }
    held.add(next.pointerId);
    next.stopPropagation();
  };
  const ignoreRelease = (next: PointerEvent) => {
    if (held.delete(next.pointerId)) next.stopPropagation();
  };
  for (const type of multiClickEvents) window.addEventListener(type, ignore, { capture: true, signal });
  window.addEventListener("pointerdown", ignorePress, { capture: true, signal: presses.signal });
  window.addEventListener("pointerup", ignoreRelease, { capture: true, signal });
  window.addEventListener("pointercancel", ignoreRelease, { capture: true, signal });
  window.addEventListener("keydown", end, { capture: true, signal });
}

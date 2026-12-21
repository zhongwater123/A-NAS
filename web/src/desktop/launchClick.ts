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

let current: AbortController | undefined;

export function ignoreRestOfClicks(event: { detail: number }) {
  // A key press clicks with detail 0, and a tap never opens anything twice.
  if (event.detail !== 1 || lastPointerWasTouch()) return;
  current?.abort();
  const guard = new AbortController();
  current = guard;
  const { signal } = guard;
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
  for (const type of multiClickEvents) window.addEventListener(type, ignore, { capture: true, signal });
  window.addEventListener("keydown", end, { capture: true, signal });
}

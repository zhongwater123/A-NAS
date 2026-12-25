import { type RefObject, useEffect, useState } from "react";

// The attribute the desktop marks each app window's root with
// (desktop/windowSnapshot.ts); ui does not import the desktop.
const WINDOW_ID = "data-window-id";

// The usual size of a toast, in px: one line of text (feedback.module.css).
const toastWidth = 320;
const toastHeight = 44;

// toastPlaceInView says whether a toast at stack, whose toasts grow up from
// its bottom around its middle, can be seen: its app window is not minimized,
// no window over it covers the place and the place is on the screen. A window
// behind the others keeps showing its toasts, so being mounted is not enough.
export function toastPlaceInView(stack: HTMLElement): boolean {
  const frame = stack.closest<HTMLElement>(`[${WINDOW_ID}]`);
  if (!frame) return true;
  if (frame.hidden) return false;
  const { width } = frame.getBoundingClientRect();
  const { left, right, bottom } = stack.getBoundingClientRect();
  const middle = (left + right) / 2;
  const half = Math.min(toastWidth, width) / 2;
  if (middle - half < 0 || middle + half > window.innerWidth || bottom > window.innerHeight) return false;
  const level = (element: HTMLElement) => Number(getComputedStyle(element).zIndex) || 0;
  return ![...document.querySelectorAll<HTMLElement>(`[${WINDOW_ID}]:not([hidden])`)].some((other) => {
    if (level(other) <= level(frame)) return false;
    const over = other.getBoundingClientRect();
    return (
      over.left < middle + half && over.right > middle - half && over.top < bottom && over.bottom > bottom - toastHeight
    );
  });
}

export function appWindowShown(element: HTMLElement): boolean {
  return !element.closest(`[${WINDOW_ID}]`)?.hasAttribute("hidden");
}

// useWindowShown follows the hidden attribute of the app window root is in;
// outside one, as in a test of a panel alone, it is shown. The desktop keeps
// a minimized window mounted and only hides its frame (AppWindow), so what a
// window polls reads this and stops meanwhile. A page in a background tab is
// the queries' own to notice (refetchIntervalInBackground).
// Start pessimistically when the caller must not read before seeing its frame.
export function useWindowShown(root: RefObject<HTMLElement | null>, initiallyShown = true): boolean {
  const [shown, setShown] = useState(initiallyShown);
  useEffect(() => {
    const frame = root.current?.closest(`[${WINDOW_ID}]`);
    const read = () => setShown(!frame?.hasAttribute("hidden"));
    read();
    if (!frame) return;
    const observer = new MutationObserver(read);
    observer.observe(frame, { attributes: true, attributeFilter: ["hidden"] });
    return () => observer.disconnect();
  }, [root]);
  return shown;
}

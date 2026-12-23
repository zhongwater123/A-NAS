import { type RefObject, useEffect, useState } from "react";

// The attribute the desktop marks each app window's root with
// (desktop/windowSnapshot.ts); ui does not import the desktop.
const WINDOW_ID = "data-window-id";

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

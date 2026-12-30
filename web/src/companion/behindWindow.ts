import { useSyncExternalStore } from "react";

// Whether a window hides the companion: in the desktop's phone layout a window fills the screen, and the
// companion shows only while no window does (companion.module.css). The desktop marks its <main> with both
// (Desktop.tsx: data-phone from ui/usePhoneLayout.ts, data-window-shown from the windows it shows).

/**
 * Whether a window fills a phone's screen: the desktop's phone layout with a window shown, read from the
 * same marks on <main> as the style that hides the companion then (companion.module.css). Nothing it
 * plays is seen, as on a hidden page.
 */
export function behindWindow(): boolean {
  return document.querySelector("main[data-phone][data-window-shown]") !== null;
}

/**
 * Calls changed each time behindWindow() turns: a window shown or gone on a phone, or the page resized into
 * or out of the phone layout with a window shown. It watches the marks themselves: a resize changes
 * data-phone while the same window stays shown.
 */
export function watchBehindWindow(changed: (behind: boolean) => void): () => void {
  let behind = behindWindow();
  const observer = new MutationObserver(() => {
    const now = behindWindow();
    if (now === behind) return;
    behind = now;
    changed(now);
  });
  observer.observe(document.body, {
    attributes: true,
    subtree: true,
    attributeFilter: ["data-phone", "data-window-shown"],
  });
  return () => observer.disconnect();
}

const subscribe = (changed: () => void) => watchBehindWindow(changed);

/** behindWindow() for a component, which renders again as it turns. */
export function useBehindWindow(): boolean {
  return useSyncExternalStore(subscribe, behindWindow);
}

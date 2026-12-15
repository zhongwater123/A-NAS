// WINDOW_ID marks each app window's root so the dock can find it by window id.
export const WINDOW_ID = "data-window-id";

const unseen = { display: "flex", opacity: "0", animation: "none", "pointer-events": "none" };
const reveals = new WeakMap<HTMLElement, () => void>();

export function releaseSnapshotReveal(element: HTMLElement) {
  reveals.get(element)?.();
}

function revealForSnapshot(element: HTMLElement) {
  releaseSnapshotReveal(element);
  const previousInert = Boolean(element.inert);
  const previousStyles = Object.entries(unseen).map(([property, value]) => {
    const previous = element.style.getPropertyValue(property);
    const priority = element.style.getPropertyPriority(property);
    element.style.setProperty(property, value);
    return { property, previous, priority };
  });
  element.inert = true;
  const release = () => {
    // Restoring a window may already have released this reveal, and a
    // subsequent draw may now own the same element's temporary styles.
    if (reveals.get(element) !== release) return;
    reveals.delete(element);
    for (const { property, previous, priority } of previousStyles) {
      element.style.setProperty(property, previous, priority);
    }
    element.inert = previousInert;
  };
  reveals.set(element, release);
  return release;
}

// snapshotWindow draws an open app window into a PNG that fits within the
// given box, for the dock's hover preview. Like the feedback screenshot it
// renders the page itself; the renderer loads on first use.
export async function snapshotWindow(id: string, box: { width: number; height: number }): Promise<string | undefined> {
  const element = document.querySelector<HTMLElement>(`[${WINDOW_ID}="${CSS.escape(id)}"]`);
  if (!element) return undefined;
  const isCurrentWindow = () => element.isConnected && element.getAttribute(WINDOW_ID) === id;
  const { domToPng } = await import("modern-screenshot");
  if (!isCurrentWindow()) return undefined;
  // A minimized window has no layout. Lay it out unseen for the capture:
  // transparent, untouchable and without replaying its opening animation.
  const release = element.hidden ? revealForSnapshot(element) : undefined;
  try {
    const bounds = element.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return undefined;
    const url = await domToPng(element, {
      scale: Math.min(box.width / bounds.width, box.height / bounds.height) * Math.min(window.devicePixelRatio || 1, 2),
      style: { opacity: "1", animation: "none", transform: "none" },
      features: { restoreScrollPosition: true },
      // Content past the window's bottom or right edge cannot show; leaving
      // it out keeps a folder of thousands of files from stalling the page
      // (3000 rows: 0.4 s instead of 10 s). Content above stays, so scrolled
      // lists keep their offset. Boxless elements such as display: contents
      // may still hold visible children.
      filter: (node) => {
        if (!(node instanceof Element)) return true;
        const { top, left, width, height } = node.getBoundingClientRect();
        return (!width && !height) || (top < bounds.bottom && left < bounds.right);
      },
      timeout: 4000,
    });
    // Minimized while the renderer still waited for its pictures, a window
    // without a reveal in force lost its layout and may be drawn blank.
    const laidOut = !element.hidden || (release !== undefined && reveals.get(element) === release);
    // A close and reopen can reuse the id, but not this window element.
    return laidOut && isCurrentWindow() ? url : undefined;
  } finally {
    release?.();
  }
}

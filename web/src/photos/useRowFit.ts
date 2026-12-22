import { useEffectEvent, useLayoutEffect, useRef } from "react";

// How much of a long title stays in sight before the row gives something up.
const titleWidth = 120;

// fits says whether everything in the row is inside it and its title readable.
function fits(row: HTMLElement) {
  const title = row.querySelector("h2");
  return row.scrollWidth <= row.clientWidth && (!title || title.clientWidth >= Math.min(title.scrollWidth, titleWidth));
}

// useRowFit keeps the buttons of a toolbar row inside the window. What the row
// holds depends on the place, the selection and the sidebar beside it, so it
// is measured rather than guessed from the window's width: only a row without
// enough room is marked data-tight, 1 and then 2, and the styles say what it
// gives up for each. The row takes the ref it returns.
export function useRowFit() {
  const row = useRef<HTMLDivElement>(null);
  const fit = useEffectEvent(() => {
    const element = row.current;
    if (!element) return;
    delete element.dataset.tight;
    for (const tight of ["1", "2"]) {
      if (fits(element)) return;
      element.dataset.tight = tight;
    }
  });
  // Every render may have changed what is in the row.
  useLayoutEffect(() => fit());
  useLayoutEffect(() => {
    if (!row.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => fit());
    observer.observe(row.current);
    return () => observer.disconnect();
  }, []);
  return row;
}

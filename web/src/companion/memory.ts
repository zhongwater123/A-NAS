// Today's memory for the companion (docs/architecture/photo-memories.md#出口). The companion
// is a public screen: it lists memories as one, so the photo service gives it only libraries
// their owner put on the public screens, keeps to every member's decisions and leaves faces out
// in the morning. A click on the companion tells the first it has not told on this device today
// and opens it (petCard.tsx); the desktop's reminder and the companion tell each memory once
// between them (photos/memorySeen.ts).
import { useEffect, useRef } from "react";

import { listMemories, type PhotoMemory } from "../photos/api";
import { memoryTold } from "../photos/memorySeen";

/** The memories are asked for again this often while the page is visible, and whenever it becomes visible. */
export const MEMORY_POLL_MS = 30 * 60_000;

/**
 * The first of today's memories on the companion that this device has not told yet, read when a click asks;
 * undefined when there is none, or the photo service did not answer. Nothing is asked unless wanted.
 */
export function useCompanionMemory(wanted: boolean): { readonly current: PhotoMemory | undefined } {
  const memory = useRef<PhotoMemory | undefined>(undefined);
  useEffect(() => {
    if (!wanted) {
      memory.current = undefined;
      return;
    }
    let latest = 0;
    let live = true;
    const load = () => {
      if (document.visibilityState !== "visible") return;
      const asked = ++latest;
      listMemories("", "companion").then(
        (items) => {
          if (live && asked === latest) memory.current = items.find((item) => !memoryTold(item));
        },
        () => {
          if (live && asked === latest) memory.current = undefined;
        },
      );
    };
    load();
    const timer = window.setInterval(load, MEMORY_POLL_MS);
    document.addEventListener("visibilitychange", load);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [wanted]);
  return memory;
}

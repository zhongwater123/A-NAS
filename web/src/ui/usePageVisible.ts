import { useSyncExternalStore } from "react";

function subscribe(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

const pageVisible = () => !document.hidden;

// usePageVisible is whether the page is in view (not a background tab), for
// what reads only while someone can see it.
export function usePageVisible(): boolean {
  return useSyncExternalStore(subscribe, pageVisible);
}

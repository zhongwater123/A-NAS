// Resources by how long they live (docs/architecture/videocut-center.md,
// 资源分级). Register a new one by its level before writing it.
import { useCallback, useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";

import { holdObjectURL, objectURLOf } from "../../model/objectURL";

// singlePlayer allows one playing element at a time: a new one pauses the
// last, so nothing plays in the background. It does not clear the source:
// React set it and would not set it again, so the element could not play
// later. The element's page clears it by unmounting it.
export function singlePlayer() {
  let current: HTMLMediaElement | null = null;
  const stop = () => {
    current?.pause();
    current = null;
  };
  return {
    // play answers whether the element began to play: false when the
    // browser refused it or the media could not be loaded.
    play: (element: HTMLMediaElement) => {
      if (current !== element) stop();
      current = element;
      return element.play().then(
        () => true,
        () => false,
      );
    },
    stop,
  };
}

// One hover preview and one song preview in the whole page: a new one stops
// the last. A page uses them through usePreview, so they stop when it goes.
const hoverPreview = singlePlayer();
const songPreview = singlePlayer();

/** The hover preview or the song preview, stopped and cleared when the page using it goes (页面级). */
export function usePreview(which: "hover" | "song") {
  const player = which === "hover" ? hoverPreview : songPreview;
  useEffect(() => () => player.stop(), [player]);
  return player;
}

/**
 * leave runs when the page goes (页面级): when it unmounts, and when the tab
 * is closed or the browser leaves it (pagehide), where no unmount comes. It
 * may run more than once, so it is safe to repeat: a request it sends uses
 * keepalive to outlive a closing tab. A page the browser kept and shows again
 * (pageshow with persisted, from the back-forward cache) left already, so
 * back runs: what leave let go has to begin anew. So does a page whose
 * effect is set up again after its cleanup ran leave (StrictMode's second
 * mounting, a hot update). Hiding the tab (visibilitychange) is not leaving.
 * Both are the latest render's.
 */
export function usePageLeave(leave: () => void, back?: () => void) {
  const onLeave = useEffectEvent(leave);
  const onBack = useEffectEvent(() => back?.());
  // The effect, its deps empty, is set up again only after its cleanup ran leave.
  const setUp = useRef(false);
  useEffect(() => {
    if (setUp.current) onBack();
    setUp.current = true;
    const hidden = () => onLeave();
    const shown = (event: PageTransitionEvent) => {
      if (event.persisted) onBack();
    };
    window.addEventListener("pagehide", hidden);
    window.addEventListener("pageshow", shown);
    return () => {
      window.removeEventListener("pagehide", hidden);
      window.removeEventListener("pageshow", shown);
      onLeave();
    };
  }, []);
}

// perPage makes one of something for each film page, by the page's shared
// state (its CutStore), and lets it go with the page: the film's preview
// (app/cut/player.ts, model/player.ts's FilmPlayer) is one, the same for every part of the page that asks.
export function perPage<Page extends object, T>(make: (page: Page) => T): (page: Page) => T {
  const made = new WeakMap<Page, T>();
  return (page) => {
    let one = made.get(page);
    if (one === undefined) {
      one = make(page);
      made.set(page, one);
    }
    return one;
  };
}

/**
 * An object URL for a page's own use (页面级), revoked when the page lets it
 * go. The URL is made when the component mounts, never while it renders: a
 * render React throws away leaves nothing to revoke. Rendering only reads the
 * live URL, so the first render has none, and a URL revoked between a render
 * and its mount is made again and drawn anew.
 */
export function useObjectURL(blob: Blob | undefined): string | undefined {
  const subscribe = useCallback(
    (changed: () => void) => {
      if (!blob) return () => undefined;
      const release = holdObjectURL(blob);
      changed();
      return release;
    },
    [blob],
  );
  return useSyncExternalStore(subscribe, () => (blob ? objectURLOf(blob) : undefined));
}

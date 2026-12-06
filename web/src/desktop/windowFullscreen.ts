import { createContext, type RefObject, use, useCallback, useEffect, useMemo, useState } from "react";

// WindowFullscreen is a window's full screen: the browser's full screen of the
// window's content, over its title bar, the desktop's rail and dock and the
// browser's own bars, as the media center's player fills the screen. An app
// that has it in place of 最大化 (AppDefinition.fullscreen) offers it from the
// title bar, and its content from its own button and keys; all of them go
// through this one toggle and read this one state, so any of them leaves what
// another entered and they always tell the same.
export interface WindowFullscreen {
  full: boolean;
  toggle: () => void;
}

// Outside a window, as in a test of an app alone, nothing fills the screen.
export const WindowFullscreenContext = createContext<WindowFullscreen>({ full: false, toggle: () => undefined });

export const useWindowFullscreen = () => use(WindowFullscreenContext);

// useFullscreen is the full screen of the element content holds. The browser
// also leaves it, on Esc, and the state follows.
export function useFullscreen(content: RefObject<HTMLElement | null>): WindowFullscreen {
  const [full, setFull] = useState(false);
  useEffect(() => {
    const update = () => setFull(content.current !== null && document.fullscreenElement === content.current);
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, [content]);
  const toggle = useCallback(() => {
    const element = content.current;
    if (!element) return;
    if (document.fullscreenElement === element) void document.exitFullscreen?.().catch(() => undefined);
    else void element.requestFullscreen?.().catch(() => undefined);
  }, [content]);
  return useMemo(() => ({ full, toggle }), [full, toggle]);
}

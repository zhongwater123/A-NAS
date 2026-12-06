import { useEffect, useRef, useState } from "react";

import styles from "../desktop/desktop.module.css";
import { type BootIdentPlayer, startBootIdent } from "./bootIdent";

export const bootIdentSeenKey = (userId: string) => `a-nas.boot-ident.seen.v1:${userId}`;

// The ident plays once for each account in each browser, the first time that
// account's desktop opens there; the browser remembers it in local storage.
// Users who ask for reduced motion never see it.
export function shouldPlayBootIdent(userId: string): boolean {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return false;
  try {
    return localStorage.getItem(bootIdentSeenKey(userId)) === null;
  } catch {
    return true;
  }
}

// Full-screen startup ident above the desktop of a signed-in account. The
// desktop keeps loading underneath; any key or pointer press skips to the
// switch-off.
export function BootSplash({ userId }: { userId: string }) {
  const [active, setActive] = useState(() => shouldPlayBootIdent(userId));
  const shellRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const playerRef = useRef<BootIdentPlayer | null>(null);

  useEffect(() => {
    if (!active || !canvasRef.current) return;
    let shown = false;
    const player = startBootIdent(canvasRef.current, {
      // Counted as seen from its first frame: skipping it after that still counts.
      onShow: () => {
        shown = true;
        try {
          localStorage.setItem(bootIdentSeenKey(userId), "1");
        } catch {
          // Storage can be unavailable; the ident then plays again on the next load.
        }
      },
      onFade: (opacity) => {
        if (shellRef.current) shellRef.current.style.opacity = String(opacity);
      },
      onDone: () => setActive(false),
    });
    if (!player) {
      setActive(false);
      return;
    }
    playerRef.current = player;
    // Keys must not reach the desktop underneath while the ident is up.
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      player.skip();
    };
    window.addEventListener("keydown", onKey, true);
    // Tabs that open together, as when the browser restores them, all start the
    // ident; the first to draw it records it, and the others, which have shown
    // nothing yet (a background tab draws no frames), close theirs.
    const onStorage = (event: StorageEvent) => {
      if (!shown && event.key === bootIdentSeenKey(userId) && event.newValue !== null) setActive(false);
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("storage", onStorage);
      player.stop();
      playerRef.current = null;
    };
  }, [active, userId]);

  if (!active) return null;
  return (
    <div
      ref={shellRef}
      className={styles.bootSplash}
      aria-hidden="true"
      onPointerDown={() => playerRef.current?.skip()}
    >
      <canvas ref={canvasRef} />
    </div>
  );
}

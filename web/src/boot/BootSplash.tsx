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
  const skipRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const shell = shellRef.current;
    if (!active || !canvas || !shell) return;
    let shown = false;
    let retired = false;
    let player: BootIdentPlayer | null = null;
    const loadDeadline = window.setTimeout(() => dismiss(), 2000);
    const dismiss = () => {
      if (retired) return;
      retired = true;
      window.clearTimeout(loadDeadline);
      setActive(false);
    };
    const skip = () => {
      if (retired) return;
      if (player) player.skip();
      else dismiss();
    };
    skipRef.current = skip;
    // Keys must not reach the desktop underneath, even while the CRT loads.
    const onKey = (event: KeyboardEvent) => {
      // A key can arrive after dismissal and before passive listener cleanup.
      if (retired || !shell.isConnected) return;
      event.preventDefault();
      event.stopPropagation();
      skip();
    };
    window.addEventListener("keydown", onKey, true);
    // Tabs that open together all start the ident; the first to draw it
    // records it, and the others, which have shown nothing yet, close theirs.
    const onStorage = (event: StorageEvent) => {
      if (!shown && event.key === bootIdentSeenKey(userId) && event.newValue !== null) dismiss();
    };
    window.addEventListener("storage", onStorage);

    // The sign-in lockup shares the scene, but never needs the CRT renderer.
    // Only the eligible full-screen ident asks for its shader code.
    void import("./crtRenderer")
      .then(({ createRenderer }) => {
        if (retired) return;
        // Eligibility can change while code is loading, before a storage event arrives.
        if (!shouldPlayBootIdent(userId)) {
          dismiss();
          return;
        }
        window.clearTimeout(loadDeadline);
        player = startBootIdent(
          canvas,
          {
            onShow: () => {
              if (retired) return;
              shown = true;
              try {
                localStorage.setItem(bootIdentSeenKey(userId), "1");
              } catch {
                // Storage can be unavailable; the ident plays again on the next load.
              }
            },
            onFade: (opacity) => {
              if (!retired) shell.style.opacity = String(opacity);
            },
            onDone: dismiss,
          },
          createRenderer,
        );
        if (!player) dismiss();
      })
      .catch(dismiss);

    return () => {
      retired = true;
      window.clearTimeout(loadDeadline);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("storage", onStorage);
      player?.stop();
      skipRef.current = null;
    };
  }, [active, userId]);

  if (!active) return null;
  return (
    <div ref={shellRef} className={styles.bootSplash} aria-hidden="true" onPointerDown={() => skipRef.current?.()}>
      <canvas ref={canvasRef} />
    </div>
  );
}

import { useEffect, useState } from "react";

import type { Dock } from "./Dock";
import { DockButton, type DockProps } from "./DockButton";
import styles from "./desktop.module.css";

// A desktop with no windows needs neither previews nor their positioning
// library. Keep the loaded dock mounted for the last window's exit animation.
export function WindowDock(props: DockProps) {
  const [Loaded, setLoaded] = useState<typeof Dock>();
  const [active, setActive] = useState<string>();
  const open = props.entries.length > 0;
  useEffect(() => {
    if (!open || Loaded) return;
    let current = true;
    void import("./Dock").then(
      ({ Dock }) => {
        if (current) setLoaded(() => Dock);
      },
      (error: unknown) => console.error("A-NAS window previews could not load", error),
    );
    return () => {
      current = false;
    };
  }, [open, Loaded]);

  // Don't replace a button under keyboard focus while the preview code arrives.
  if (Loaded && (!active || !props.entries.some((entry) => entry.id === active))) return <Loaded {...props} />;
  if (!open) return null;
  // A slow or unavailable preview chunk must never strand a minimized window.
  return (
    <nav className={`${styles.taskShelf} ${styles.visible}`} aria-label="已打开窗口">
      {props.entries.map((entry) => (
        <DockButton
          key={entry.id}
          entry={entry}
          focusedID={props.focusedID}
          onOpen={props.onOpen}
          onMinimize={props.onMinimize}
          onFocus={() => setActive(entry.id)}
          onBlur={() => setActive(undefined)}
        />
      ))}
    </nav>
  );
}

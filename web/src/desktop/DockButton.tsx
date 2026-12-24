import type { ComponentProps, Ref } from "react";

import type { AppGlyph } from "../media/MediaCenterGlyph";
import styles from "./desktop.module.css";

export interface DockEntry {
  id: string;
  title: string;
  minimized: boolean;
  // This window's open sequence, unchanged while it stays open.
  opened: number;
  icon: AppGlyph;
  tone: string;
}

export interface DockProps {
  entries: DockEntry[];
  focusedID?: string;
  onOpen: (id: string) => void;
  onMinimize: (id: string) => void;
  onClose: (id: string) => void;
}

type ButtonProps = ComponentProps<"button"> &
  Pick<DockProps, "focusedID" | "onOpen" | "onMinimize"> & {
    entry: DockEntry;
    leaving?: boolean;
    highlightRef?: Ref<HTMLSpanElement>;
    onDismiss?: (keyboard: boolean) => void;
  };

// The button works both on its own and as a Radix trigger once previews load.
export function DockButton({
  entry,
  focusedID,
  onOpen,
  onMinimize,
  leaving = false,
  highlightRef,
  onDismiss,
  onClick,
  ...trigger
}: ButtonProps) {
  const state = entry.minimized ? "minimized" : entry.id === focusedID ? "focused" : "background";
  const action = { minimized: "恢复", focused: "最小化", background: "切换到" }[state];
  const Icon = entry.icon;
  return (
    <button
      {...trigger}
      className={`${styles.dockItem} ${styles[state] ?? ""} ${leaving ? styles.leaving : ""}`}
      aria-label={action + entry.title}
      aria-current={state === "focused" && !leaving ? "true" : undefined}
      aria-hidden={leaving || undefined}
      inert={leaving}
      tabIndex={leaving ? -1 : undefined}
      onClick={(event) => {
        onClick?.(event);
        onDismiss?.(event.detail === 0);
        if (state === "focused") onMinimize(entry.id);
        else onOpen(entry.id);
      }}
    >
      <span className={styles.dockHighlight} aria-hidden="true" ref={highlightRef} />
      <span className={`${styles.dockIcon} ${styles[`icon-${entry.tone}`] ?? ""}`}>
        <Icon aria-hidden="true" />
      </span>
      <span className={styles.dockDot} aria-hidden="true" />
    </button>
  );
}

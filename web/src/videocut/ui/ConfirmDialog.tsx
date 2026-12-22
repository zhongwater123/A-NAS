// Shared confirm dialog. The left action receives initial focus. Escape
// and × dismiss without navigating when the left action opens another page.
// Callers own open state and unmount the dialog after an action.
import { X } from "lucide-react";
import { AlertDialog } from "radix-ui";
import type { ReactNode } from "react";

import { messages } from "./messages";
import styles from "./venus.module.css";
import { useWindowRoot } from "./windowRoot";

export function ConfirmDialog({
  title,
  cancel = messages.cancel,
  message,
  confirm,
  confirmDisabled = false,
  confirmTone = "danger",
  onConfirm,
  onCancel,
  onDismiss = onCancel,
}: {
  title: string;
  cancel?: string;
  /** What is asked: a sentence, or a line each in an element of its own. */
  message: ReactNode;
  confirm: string;
  confirmDisabled?: boolean;
  confirmTone?: "danger" | "primary";
  onConfirm: () => void;
  onCancel: () => void;
  /** Escape and × can simply dismiss when the left action would navigate. */
  onDismiss?: () => void;
}) {
  // Inside the window, never over the whole desktop (WindowRoot).
  const container = useWindowRoot();
  if (!container) throw new Error("ConfirmDialog opens inside VideoCutPanel");
  return (
    <AlertDialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
    >
      <AlertDialog.Portal container={container.current}>
        <AlertDialog.Overlay className={styles.dialogBackdrop} />
        <AlertDialog.Content className={`${styles.dialog} ${styles.confirm}`}>
          <header className={styles.confirmHead}>
            <AlertDialog.Title>{title}</AlertDialog.Title>
            <button
              type="button"
              className={`${styles.iconButton} ${styles.small}`}
              aria-label={messages.close}
              title={messages.close}
              onClick={onDismiss}
            >
              <X size={16} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </header>
          {/* A block, so the message may be several lines of its own. */}
          <AlertDialog.Description asChild>
            <div className={styles.confirmBody}>{message}</div>
          </AlertDialog.Description>
          <footer className={styles.confirmFoot}>
            <AlertDialog.Cancel
              className={`${styles.action} ${styles.quiet}`}
              onClick={(event) => {
                event.preventDefault();
                onCancel();
              }}
            >
              {cancel}
            </AlertDialog.Cancel>
            {/* Action would also close the dialog, which reports a cancel: it
                confirms only, and the caller closes it as it does for onCancel. */}
            <AlertDialog.Action
              className={`${styles.action} ${confirmTone === "primary" ? styles.primary : styles.danger}`}
              disabled={confirmDisabled}
              onClick={(event) => {
                event.preventDefault();
                onConfirm();
              }}
            >
              {confirm}
            </AlertDialog.Action>
          </footer>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

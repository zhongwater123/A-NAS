// ConfirmDialog asks before something that cannot be taken back (PRD A.1,
// the prototype's #dlg-del): centred, over a 60% black backdrop, 440 wide.
// Its head names what is asked and closes it with ×; the message is under a
// line; the foot has 取消 and the dangerous button, its words in magenta.
// Radix's AlertDialog keeps focus in it and takes Escape. It is open while
// mounted: onConfirm and onCancel each close it by unmounting it, and
// exactly one of them runs.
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
  onConfirm,
  onCancel,
}: {
  title: string;
  cancel?: string;
  /** What is asked: a sentence, or a line each in an element of its own. */
  message: ReactNode;
  confirm: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  // Inside the window, never over the whole desktop (WindowRoot).
  const container = useWindowRoot();
  if (!container) throw new Error("ConfirmDialog opens inside VideoCutPanel");
  return (
    <AlertDialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialog.Portal container={container.current}>
        <AlertDialog.Overlay className={styles.dialogBackdrop} />
        <AlertDialog.Content className={`${styles.dialog} ${styles.confirm}`}>
          <header className={styles.confirmHead}>
            <AlertDialog.Title>{title}</AlertDialog.Title>
            {/* × cancels, as 取消 and Escape. Not a second AlertDialog.Cancel:
                the dialog opens with its focus on the one it has, 取消. */}
            <button
              type="button"
              className={`${styles.iconButton} ${styles.small}`}
              aria-label={messages.close}
              title={messages.close}
              onClick={onCancel}
            >
              <X size={16} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </header>
          {/* A block, so the message may be several lines of its own. */}
          <AlertDialog.Description asChild>
            <div className={styles.confirmBody}>{message}</div>
          </AlertDialog.Description>
          <footer className={styles.confirmFoot}>
            <AlertDialog.Cancel className={`${styles.action} ${styles.quiet}`}>{cancel}</AlertDialog.Cancel>
            {/* Action would also close the dialog, which reports a cancel: it
                confirms only, and the caller closes it as it does for onCancel. */}
            <AlertDialog.Action
              className={`${styles.action} ${styles.danger}`}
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

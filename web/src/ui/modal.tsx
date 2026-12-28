// Modal is a dialog inside a window. It stays in the window, as the desktop's
// other in-window dialogs do, so the rest of the desktop keeps working;
// Escape and the close button end it unless it is busy. It follows the
// window's palette through the --ph-* variables its root sets.
import { X } from "lucide-react";
import { Dialog } from "radix-ui";
import { type ReactNode, type RefObject, useRef, useState } from "react";

import { lastPointerWasTouch } from "../lib/touch";
import styles from "./modal.module.css";
import { escapeBelongsElsewhere } from "./windowAlert";

// ModalClose is the dialog's own 取消: it closes it as the × does, so it
// asks about unsaved content too.
export const ModalClose = Dialog.Close;

// field is what the member fills in, as opposed to the dialog's buttons.
const field = "input:not([type=file], [type=hidden]), select, textarea";
// first is a field to start in. Typing would change a date, which the forms
// fill in already, and Space a checkbox, which some act on at once.
const first =
  "input:enabled:not([type=file], [type=hidden], [type=date], [type=checkbox], [type=radio]), select:enabled, textarea:enabled";

// Radix hears Escape on the document for whichever dialog is on top,
// including the unsaved changes question. Keep the body fallback when
// no control has focus.
function handleEscape(
  event: KeyboardEvent,
  container: HTMLElement | null,
  content: HTMLElement | null,
  onEscape?: (event: KeyboardEvent) => void,
) {
  const target = event.target instanceof Element ? event.target : null;
  const elsewhere = container && target && target !== target.ownerDocument.body && !container.contains(target);
  if (elsewhere || escapeBelongsElsewhere(event, content)) event.preventDefault();
  else onEscape?.(event);
}

export function Modal({
  title,
  container,
  busy,
  dirty,
  wide,
  large,
  onClose,
  onEscape,
  children,
  footer,
}: {
  title: string;
  // container is the window, where the dialog opens.
  container: RefObject<HTMLElement | null>;
  busy?: boolean;
  // dirty says the dialog holds something the member entered and has not
  // saved. Closing it any way then asks first; a caller that takes the
  // dialog away itself, after saving, is not asked.
  dirty?: boolean;
  wide?: boolean;
  // large holds a grid of photos, which scrolls on its own.
  large?: boolean;
  onClose: () => void;
  // onEscape lets a dialog with steps of its own take Escape back a step;
  // preventing the event keeps the dialog open.
  onEscape?: (event: KeyboardEvent) => void;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  const edited = useRef<HTMLElement | undefined>(undefined);
  const [asking, setAsking] = useState(false);
  const leave = () => {
    if (busy) return;
    if (dirty) setAsking(true);
    else onClose();
  };
  return (
    <Dialog.Root
      open
      modal={false}
      onOpenChange={(open) => {
        if (!open) leave();
      }}
    >
      <Dialog.Portal container={container.current}>
        <Backdrop onPress={leave} />
        <Dialog.Content
          ref={content}
          className={`${styles.fcModal} ${wide ? styles.wide : ""} ${large ? styles.large : ""}`}
          aria-describedby={undefined}
          inert={asking}
          onFocus={(event) => {
            if (event.target.matches(field)) edited.current = event.target;
          }}
          onInteractOutside={(event) => event.preventDefault()}
          onOpenAutoFocus={(event) => {
            // Radix would start on the ×, where typing is lost and Enter
            // closes the dialog. It does not ask when a field with autoFocus
            // has the focus already. After a tap no field takes it, since
            // that would raise the keyboard over the dialog.
            event.preventDefault();
            const start = lastPointerWasTouch() ? null : content.current?.querySelector<HTMLElement>(first);
            (start ?? content.current)?.focus();
          }}
          onEscapeKeyDown={(event) => handleEscape(event, container.current, content.current, onEscape)}
        >
          <header className={styles.fcModalHead}>
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close className={styles.fcModalClose} aria-label="关闭" disabled={busy}>
              <X size={17} />
            </Dialog.Close>
          </header>
          <div className={styles.fcModalBody}>{children}</div>
          {footer && <footer className={styles.fcModalFoot}>{footer}</footer>}
        </Dialog.Content>
        {asking && (
          <Unsaved container={container} edited={edited} onStay={() => setAsking(false)} onDiscard={onClose} />
        )}
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// Backdrop dims the window behind a dialog; pressing it closes the dialog.
function Backdrop({ className = "", onPress }: { className?: string; onPress: () => void }) {
  return (
    <div
      className={`${styles.fcBackdrop} ${className}`}
      aria-hidden="true"
      onPointerDown={onPress}
      // The press would otherwise take the focus from the question it opens.
      onMouseDown={(event) => event.preventDefault()}
    />
  );
}

// Unsaved asks, over a dialog being closed, whether to give up what was
// entered. Staying is what Escape, a press outside and Enter do; it gives
// the focus back to the field the member was in, to go on writing.
function Unsaved({
  container,
  edited,
  onStay,
  onDiscard,
}: {
  container: RefObject<HTMLElement | null>;
  edited: RefObject<HTMLElement | undefined>;
  onStay: () => void;
  onDiscard: () => void;
}) {
  const content = useRef<HTMLDivElement>(null);
  const stay = useRef<HTMLButtonElement>(null);
  return (
    <Dialog.Root
      open
      modal={false}
      onOpenChange={(open) => {
        if (!open) onStay();
      }}
    >
      <Dialog.Portal container={container.current}>
        <Backdrop className={styles.over} onPress={onStay} />
        <Dialog.Content
          ref={content}
          role="alertdialog"
          className={`${styles.fcModal} ${styles.unsaved}`}
          aria-describedby={undefined}
          onInteractOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => handleEscape(event, container.current, content.current)}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            stay.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            edited.current?.focus();
          }}
        >
          <Dialog.Title>放弃未保存的内容？</Dialog.Title>
          <div className={styles.fcUnsavedActions}>
            <Dialog.Close ref={stay}>继续编辑</Dialog.Close>
            <button type="button" className={styles.discard} onClick={onDiscard}>
              放弃
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

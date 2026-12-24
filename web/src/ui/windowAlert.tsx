// WindowAlert asks, inside a window, before something that cannot be undone,
// such as taking a share back. Like Modal it stays in the window, so the rest
// of the desktop keeps working, and it gives the focus back to what opened
// it as it closes. It starts on initialFocus, the answer that changes
// nothing, so Enter does not do the thing asked about, and Escape closes it
// unless it is busy. The feature draws it: className and the children are
// its own, as 分享 keeps its palette.
import { Dialog } from "radix-ui";
import { type ReactNode, type RefObject, useRef } from "react";

import { composing } from "../lib/keys";
import { useReturnFocus } from "./useReturnFocus";

export const WindowAlertTitle = Dialog.Title;
export const WindowAlertDescription = Dialog.Description;
// WindowAlertClose is the alert's 取消.
export const WindowAlertClose = Dialog.Close;

// escapeBelongsElsewhere is true for an Escape a dialog should leave alone.
// Radix hears Escape anywhere on the page; one that drops pinyin candidates,
// or is meant for a dialog opened over this one or in another window, does
// not close this one.
export function escapeBelongsElsewhere(event: KeyboardEvent, content: Element | null): boolean {
  const pressedIn = event.target instanceof Element ? event.target.closest("[role$=dialog]") : null;
  return composing(event) || Boolean(pressedIn && !pressedIn.contains(content));
}

export function WindowAlert({
  className,
  busy,
  initialFocus,
  onClose,
  children,
}: {
  className?: string;
  busy?: boolean;
  initialFocus: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  const returnFocus = useReturnFocus();
  return (
    <Dialog.Root
      open
      modal={false}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <Dialog.Content
        ref={content}
        className={className}
        role="alertdialog"
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          initialFocus.current?.focus();
        }}
        onCloseAutoFocus={returnFocus}
        onEscapeKeyDown={(event) => {
          if (escapeBelongsElsewhere(event, content.current)) event.preventDefault();
        }}
      >
        {children}
      </Dialog.Content>
    </Dialog.Root>
  );
}

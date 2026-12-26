import { X } from "lucide-react";
import { Dialog } from "radix-ui";
import type { ReactNode, RefObject } from "react";

import { composing } from "../lib/keys";
import feedbackStyles from "./feedback.module.css";
import { useReturnFocus } from "./useReturnFocus";
import { appWindowShown } from "./useWindowShown";

interface Props {
  title: string;
  summary: string;
  className: string;
  onClose: () => void;
  children: ReactNode;
}

// A picker may own just one window. It must not take focus from the
// foreground window, or close when Escape belongs to a sibling.
type PickerOwner = { dialog: RefObject<HTMLDivElement | null>; active: boolean; label: string };
export const PickerTitle = Dialog.Title;

export function PickerLayer({
  owner,
  backdrop,
  className,
  onClose,
  children,
}: Pick<Props, "className" | "onClose" | "children"> & {
  owner?: PickerOwner;
  backdrop: string;
}) {
  const returnFocus = useReturnFocus();
  return (
    <Dialog.Root open modal={false} onOpenChange={(open) => !open && onClose()}>
      <div
        className={backdrop}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <Dialog.Content
          ref={owner?.dialog}
          className={className}
          aria-describedby={undefined}
          {...(owner && { "aria-labelledby": undefined, "aria-label": owner.label })}
          onInteractOutside={(event) => event.preventDefault()}
          onOpenAutoFocus={(event) => {
            if (!owner) return;
            event.preventDefault();
            const content = owner.dialog.current;
            if (owner.active && content && appWindowShown(content)) content.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={(event) => {
            const content = owner?.dialog.current;
            if (
              composing(event) ||
              (owner &&
                (!owner.active ||
                  !content ||
                  !appWindowShown(content) ||
                  !(event.target instanceof Node) ||
                  !content.contains(event.target)))
            )
              event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            if (owner && !owner.active) event.preventDefault();
            else returnFocus(event);
          }}
        >
          {children}
        </Dialog.Content>
      </div>
    </Dialog.Root>
  );
}

export function PickerDialog({ title, summary, className, onClose, children }: Props) {
  return (
    <PickerLayer
      backdrop={feedbackStyles.phDialogBackdrop}
      className={[feedbackStyles.phDialog, className].join(" ")}
      onClose={onClose}
    >
      <header>
        <Dialog.Title asChild>
          <h3>{title}</h3>
        </Dialog.Title>
        <small>{summary}</small>
        <Dialog.Close className={feedbackStyles.phDialogClose} aria-label="关闭">
          <X />
        </Dialog.Close>
      </header>
      {children}
    </PickerLayer>
  );
}

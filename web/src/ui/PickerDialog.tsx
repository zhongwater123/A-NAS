import { X } from "lucide-react";
import { Dialog } from "radix-ui";
import type { ReactNode } from "react";

import { composing } from "../lib/keys";
import feedbackStyles from "./feedback.module.css";
import { useReturnFocus } from "./useReturnFocus";

interface Props {
  title: string;
  summary: string;
  className: string;
  onClose: () => void;
  children: ReactNode;
}

// Keep keyboard events inside the picker over the viewer, and return focus on close.
export function PickerDialog({ title, summary, className, onClose, children }: Props) {
  const returnFocus = useReturnFocus();
  return (
    <Dialog.Root open modal={false} onOpenChange={(open) => !open && onClose()}>
      <div
        className={feedbackStyles.phDialogBackdrop}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <Dialog.Content
          className={`${feedbackStyles.phDialog} ${className}`}
          aria-describedby={undefined}
          onInteractOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (composing(event)) event.preventDefault();
          }}
          onCloseAutoFocus={returnFocus}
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
        </Dialog.Content>
      </div>
    </Dialog.Root>
  );
}

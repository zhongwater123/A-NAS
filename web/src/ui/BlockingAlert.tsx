import { Dialog } from "radix-ui";
import { type ReactNode, useRef, useState } from "react";

// Unlike an in-window Modal, this alert blocks its owning workspace until
// an explicit action. Radix owns focus containment and dismissal.
export function BlockingAlert({
  open,
  title,
  leading,
  descriptionId,
  layerClassName,
  cardClassName,
  returnFallback,
  mayRestoreFocus,
  children,
}: {
  open: boolean;
  title: string;
  leading?: ReactNode;
  descriptionId?: string;
  layerClassName: string;
  cardClassName: string;
  returnFallback: (anchor: HTMLElement | null) => HTMLElement | null | undefined;
  mayRestoreFocus: () => boolean;
  children: ReactNode;
}) {
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const fallback = useRef<HTMLElement | null | undefined>(null);
  return (
    <>
      <span ref={setAnchor} hidden />
      <Dialog.Root open={open}>
        {open && (
          <Dialog.Portal container={anchor?.parentElement}>
            <Dialog.Overlay className={layerClassName} asChild>
              <div>
                <Dialog.Content
                  ref={card}
                  className={cardClassName}
                  role="alertdialog"
                  aria-describedby={descriptionId}
                  onEscapeKeyDown={(event) => event.preventDefault()}
                  onInteractOutside={(event) => event.preventDefault()}
                  onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    const current = card.current?.ownerDocument.activeElement;
                    previous.current = current instanceof HTMLElement ? current : null;
                    fallback.current = returnFallback(anchor);
                    card.current?.focus({ preventScroll: true });
                  }}
                  onCloseAutoFocus={(event) => {
                    event.preventDefault();
                    if (!mayRestoreFocus()) return;
                    const before = previous.current;
                    const backup = fallback.current;
                    const doc = before?.ownerDocument ?? backup?.ownerDocument;
                    // A new surface may already have taken focus while closing.
                    if (!doc || (doc.activeElement !== doc.body && doc.activeElement !== card.current)) return;
                    if (before?.isConnected && before !== doc.body) before.focus({ preventScroll: true });
                    if (doc.activeElement === doc.body && backup?.isConnected) backup.focus({ preventScroll: true });
                  }}
                >
                  {leading}
                  <Dialog.Title>{title}</Dialog.Title>
                  {children}
                </Dialog.Content>
              </div>
            </Dialog.Overlay>
          </Dialog.Portal>
        )}
      </Dialog.Root>
    </>
  );
}

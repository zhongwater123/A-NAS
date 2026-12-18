import { DropdownMenu } from "radix-ui";
import { type ReactNode, useRef, useState } from "react";
import { createPortal } from "react-dom";

import styles from "./floating.module.css";

// Menu is a list of choices that opens under the button that names it, on
// Radix's dropdown menu: outside the window, above every window, with the
// arrow keys moving through its items. Its items are MenuItems; RowMenu is
// the … menu at the end of a list row, for items that are only words; MenuAt
// opens at a point.
export function Menu({
  label,
  trigger,
  triggerClassName,
  className = "",
  align = "start",
  children,
}: {
  label: string;
  trigger: ReactNode;
  triggerClassName?: string;
  className?: string;
  align?: "start" | "center" | "end";
  children: ReactNode;
}) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger className={triggerClassName} aria-label={label}>
        {trigger}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className={`${styles.floating} ${className}`}
          align={align}
          sideOffset={8}
          collisionPadding={12}
        >
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

// MenuItem is one choice; current marks the one in use.
export function MenuItem({
  className = "",
  current,
  asButton = false,
  onSelect,
  children,
}: {
  className?: string;
  current?: boolean;
  asButton?: boolean;
  onSelect: (event: Event) => void;
  children: ReactNode;
}) {
  return (
    <DropdownMenu.Item
      asChild={asButton}
      className={`${styles.floatingItem} ${className}`}
      data-current={current || undefined}
      onSelect={onSelect}
    >
      {asButton ? <button type="button">{children}</button> : children}
    </DropdownMenu.Item>
  );
}

// MenuAt is a Menu that opens at a point instead of under a button: a right
// click or a long press on something the page does not draw itself, such as
// the companion. It is open while at is set; closing it, by a choice, Esc, or
// a press or focus elsewhere, calls onClose. Closed from the menu itself (a
// choice or Esc), the focus goes where returnFocus puts it; closed by a press
// or focus elsewhere, it stays there. Focus landing in keepOpenOn (a selector)
// leaves it open: the companion's own hit area takes the focus as a touch long
// press ends, in the gesture that opened the menu.
export function MenuAt({
  at,
  label,
  className = "",
  onClose,
  returnFocus,
  keepOpenOn,
  leaveOnTab = false,
  children,
}: {
  at: { x: number; y: number } | null;
  label: string;
  className?: string;
  onClose: () => void;
  returnFocus: () => void;
  keepOpenOn?: string;
  leaveOnTab?: boolean;
  children: ReactNode;
}) {
  const elsewhere = useRef(false);
  // Radix places the menu against its trigger: an empty one at the point, on
  // the page itself, so no transformed parent moves it.
  const anchor = createPortal(
    <DropdownMenu.Trigger asChild>
      <span aria-hidden="true" style={{ position: "fixed", left: at?.x ?? 0, top: at?.y ?? 0 }} />
    </DropdownMenu.Trigger>,
    document.body,
  );
  return (
    <DropdownMenu.Root
      open={at !== null}
      modal={false}
      onOpenChange={(open) => {
        if (open) return;
        const back = !elsewhere.current;
        elsewhere.current = false;
        onClose();
        if (back) returnFocus();
      }}
    >
      {anchor}
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          aria-label={label}
          // Named by label, not by the empty trigger Radix would name it after.
          aria-labelledby={undefined}
          style={at ? undefined : { display: "none" }}
          className={`${styles.floating} ${className}`}
          align="start"
          sideOffset={4}
          collisionPadding={8}
          onFocusOutside={(event) => {
            if (keepOpenOn && event.target instanceof Element && event.target.closest(keepOpenOn))
              event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (!event.defaultPrevented) elsewhere.current = true;
          }}
          // returnFocus has placed the focus already; not on the empty trigger.
          onCloseAutoFocus={(event) => event.preventDefault()}
          onKeyDownCapture={
            leaveOnTab
              ? (event) => {
                  if (event.key !== "Tab" || event.ctrlKey || event.altKey || event.metaKey) return;
                  // Leave from the invoking control, not from the end of the
                  // portal. Stop the menu's Tab handling but allow native Tab.
                  event.stopPropagation();
                  returnFocus();
                  elsewhere.current = false;
                  onClose();
                }
              : undefined
          }
        >
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

// A submenu uses the same Radix keyboard, collision and dismissal handling
// as its parent, even when it grows beyond the parent card.
export function MenuSub({
  trigger,
  className = "",
  children,
}: {
  trigger: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu.Sub open={open} onOpenChange={setOpen}>
      <DropdownMenu.SubTrigger asChild className={styles.floatingItem}>
        <button ref={anchor} type="button">
          {trigger}
        </button>
      </DropdownMenu.SubTrigger>
      <DropdownMenu.Portal>
        <DropdownMenu.SubContent
          className={`${styles.floating} ${className}`}
          style={open ? undefined : { display: "none" }}
          onFocusOutside={(event) => {
            // Moving the pointer from the trigger can briefly focus its
            // parent menu before the pointer reaches this portaled submenu.
            if (event.target === anchor.current?.closest("[role=menu]")) event.preventDefault();
          }}
          sideOffset={4}
          collisionPadding={8}
        >
          {children}
        </DropdownMenu.SubContent>
      </DropdownMenu.Portal>
    </DropdownMenu.Sub>
  );
}

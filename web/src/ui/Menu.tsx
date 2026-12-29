import { DropdownMenu } from "radix-ui";
import { type ComponentProps, type ReactNode, useRef } from "react";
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
  title,
  disabled,
  contentLabel,
  className = "",
  align = "start",
  side = "bottom",
  open,
  onOpenChange,
  onPointerDownOutside,
  onCloseAutoFocus,
  children,
}: {
  label: string;
  trigger: ReactNode;
  triggerClassName?: string;
  title?: string;
  disabled?: boolean;
  contentLabel?: string;
  className?: string;
  align?: "start" | "center" | "end";
  side?: "top" | "bottom";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onPointerDownOutside?: ComponentProps<typeof DropdownMenu.Content>["onPointerDownOutside"];
  onCloseAutoFocus?: ComponentProps<typeof DropdownMenu.Content>["onCloseAutoFocus"];
  children: ReactNode;
}) {
  return (
    <DropdownMenu.Root modal={false} open={open} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger className={triggerClassName} aria-label={label} title={title} disabled={disabled}>
        {trigger}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className={`${styles.floating} ${className}`}
          align={align}
          side={side}
          {...(contentLabel ? { "aria-label": contentLabel, "aria-labelledby": undefined } : {})}
          onPointerDownOutside={onPointerDownOutside}
          onCloseAutoFocus={onCloseAutoFocus}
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
  disabled,
  asButton = false,
  onSelect,
  children,
}: {
  className?: string;
  current?: boolean;
  disabled?: boolean;
  asButton?: boolean;
  onSelect: (event: Event) => void;
  children: ReactNode;
}) {
  return (
    <DropdownMenu.Item
      asChild={asButton}
      className={`${styles.floatingItem} ${className}`}
      data-current={current || undefined}
      disabled={disabled}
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
  vnasPrivate,
  leaveOnTab = false,
  children,
}: {
  at: { x: number; y: number } | null;
  label: string;
  className?: string;
  onClose: () => void;
  returnFocus: () => void;
  keepOpenOn?: string;
  vnasPrivate?: string;
  leaveOnTab?: boolean;
  children: ReactNode;
}) {
  const elsewhere = useRef(false);
  // left: the person closed the menu, rather than its owner.
  const left = useRef(false);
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
        left.current = true;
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
          data-vnas-private={vnasPrivate}
          // Named by label, not by the empty trigger Radix would name it after.
          aria-labelledby={undefined}
          style={at ? undefined : { display: "none" }}
          className={`${styles.floating} ${className}`}
          align="start"
          sideOffset={4}
          collisionPadding={8}
          onContextMenu={(event) => event.preventDefault()}
          onFocusOutside={(event) => {
            if (keepOpenOn && event.target instanceof Element && event.target.closest(keepOpenOn))
              event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (!event.defaultPrevented) elsewhere.current = true;
          }}
          // Never on the empty trigger. Leaving the menu has placed the focus;
          // a menu its owner took away returns the focus it still held.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!left.current && document.activeElement === document.body) returnFocus();
            left.current = false;
          }}
          onKeyDownCapture={
            leaveOnTab
              ? (event) => {
                  if (event.key !== "Tab" || event.ctrlKey || event.altKey || event.metaKey) return;
                  // Leave from the invoking control, not from the end of the
                  // portal. Stop the menu's Tab handling but allow native Tab.
                  event.stopPropagation();
                  returnFocus();
                  elsewhere.current = false;
                  left.current = true;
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

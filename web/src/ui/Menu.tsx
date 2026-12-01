import { DropdownMenu } from "radix-ui";
import type { ReactNode } from "react";

import styles from "./floating.module.css";

// Menu is a list of choices that opens under the button that names it, on
// Radix's dropdown menu: outside the window, above every window, with the
// arrow keys moving through its items. Its items are MenuItems; RowMenu is
// the … menu at the end of a list row, for items that are only words.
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
  onSelect,
  children,
}: {
  className?: string;
  current?: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <DropdownMenu.Item
      className={`${styles.floatingItem} ${className}`}
      data-current={current || undefined}
      onSelect={onSelect}
    >
      {children}
    </DropdownMenu.Item>
  );
}

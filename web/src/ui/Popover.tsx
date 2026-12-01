import { Popover as Radix } from "radix-ui";
import type { ReactNode } from "react";

import styles from "./floating.module.css";

// Popover is a card that opens beside the button that names it, on Radix's
// popover: outside the window, above every window, so no window clips it.
// Escape or a click elsewhere closes it and gives the focus back to the
// button. label names both the button and the card, so a button that shows
// only an icon still says what it opens.
export function Popover({
  label,
  trigger,
  triggerClassName,
  className = "",
  align = "center",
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
    <Radix.Root>
      <Radix.Trigger className={triggerClassName} aria-label={label} title={label}>
        {trigger}
      </Radix.Trigger>
      <Radix.Portal>
        <Radix.Content
          className={`${styles.floating} ${className}`}
          align={align}
          sideOffset={8}
          collisionPadding={12}
          aria-label={label}
        >
          {children}
        </Radix.Content>
      </Radix.Portal>
    </Radix.Root>
  );
}

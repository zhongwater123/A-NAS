import { DropdownMenu } from "radix-ui";
import { type ReactNode, useRef, useState } from "react";

import styles from "./floating.module.css";

// A submenu uses the same Radix keyboard, collision and dismissal handling
// as its parent, even when it grows beyond the parent card. It has its own
// module because only the music window has one, and Menu.tsx serves others.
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
          onContextMenu={(event) => event.preventDefault()}
        >
          {children}
        </DropdownMenu.SubContent>
      </DropdownMenu.Portal>
    </DropdownMenu.Sub>
  );
}

import { useEffect, useState } from "react";

import styles from "./companion.module.css";
import { setCompanionMode, useCompanionMode } from "./quiet";

type Menu = typeof import("../ui/Menu");

interface Props {
  at: { x: number; y: number } | null;
  onClose: () => void;
  returnFocus: () => void;
}

// The card loads at idle. Only a right click, long press or menu key needs
// the dropdown and its positioning code. Keep it mounted for exit and focus.
export function CompanionMenu({ at, onClose, returnFocus }: Props) {
  const mode = useCompanionMode();
  const [components, setComponents] = useState<Menu>();
  useEffect(() => {
    if (!at || components) return;
    // Until Radix takes over, don't let a late download reopen a dismissed
    // menu or steal focus from a window the member has already switched to.
    let current = true;
    const dismiss = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(".dsh-pet-hit")) return;
      onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      returnFocus();
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss, true);
    document.addEventListener("keydown", escape, true);
    void import("../ui/Menu").then(
      (menu) => {
        if (current) setComponents(menu);
      },
      (error: unknown) => {
        if (!current) return;
        console.error("A-NAS companion menu could not load", error);
        onClose();
      },
    );
    return () => {
      current = false;
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [at, components, onClose, returnFocus]);
  if (!components) return null;
  const { MenuAt, MenuItem } = components;
  return (
    <MenuAt
      at={at}
      label="大肥鱼"
      className={styles.menu}
      onClose={onClose}
      returnFocus={returnFocus}
      keepOpenOn=".dsh-pet-hit"
    >
      <MenuItem onSelect={() => setCompanionMode(mode === "quiet" ? "normal" : "quiet")}>
        {mode === "quiet" ? "叫醒她" : "让她安静"}
      </MenuItem>
      <MenuItem onSelect={() => setCompanionMode("hidden")}>隐藏伙伴</MenuItem>
      <small>隐藏后在 设置 → 概览 里打开</small>
    </MenuAt>
  );
}

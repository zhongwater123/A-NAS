import { type KeyboardEvent, useLayoutEffect, useRef } from "react";

import { useWindowActive } from "../desktop/windowActivation";
import { composing } from "../lib/keys";
import { appWindowShown } from "../ui/useWindowShown";

// A picker belongs to its Settings window, not to the desktop's global
// keyboard handlers. Opening focuses the picker; closing restores the
// opener only while focus has not moved into another window or control.
export function useImagePickerDialog(close: () => void) {
  const dialog = useRef<HTMLDivElement>(null);
  const active = useWindowActive();
  const ownerActive = useRef(active);
  useLayoutEffect(() => {
    ownerActive.current = active;
  }, [active]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element || !ownerActive.current || !appWindowShown(element)) return;
    const document = element.ownerDocument;
    const opener = document.activeElement;
    element.focus({ preventScroll: true });
    return () => {
      const focus = document.activeElement;
      if (
        ownerActive.current &&
        opener instanceof HTMLElement &&
        opener.isConnected &&
        appWindowShown(opener) &&
        (focus === document.body || element.contains(focus))
      ) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      composing(event.nativeEvent) ||
      !active ||
      !appWindowShown(event.currentTarget) ||
      !(event.target instanceof Node) ||
      !event.currentTarget.contains(event.target)
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  return { dialog, onKeyDown };
}

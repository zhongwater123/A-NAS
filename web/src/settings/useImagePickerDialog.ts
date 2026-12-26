import { useCallback, useLayoutEffect, useRef } from "react";

import { useWindowActive } from "../desktop/windowActivation";
import { appWindowShown } from "../ui/useWindowShown";

// Keep focus in the picker as the image selection changes stage.
export function useImagePickerDialog() {
  const dialog = useRef<HTMLDivElement>(null);
  const active = useWindowActive();
  const ownerActive = useRef(active);
  useLayoutEffect(() => {
    ownerActive.current = active;
  }, [active]);

  // Keep key ownership before a stage removes its focused control. A delayed
  // decode must inspect focus now, not assume the original picker still owns it.
  const focusBeforeStageChange = useCallback((sourceOnly: boolean) => {
    const element = dialog.current;
    if (!element || !ownerActive.current || !appWindowShown(element)) return;
    const focus = element.ownerDocument.activeElement;
    if (!focus || !element.contains(focus)) return;
    if (sourceOnly && !focus.closest('[role="tablist"], [role="tabpanel"]')) return;
    element.focus({ preventScroll: true });
  }, []);
  const beforePreview = useCallback(() => focusBeforeStageChange(true), [focusBeforeStageChange]);
  const beforeReselect = useCallback(() => focusBeforeStageChange(false), [focusBeforeStageChange]);

  return { dialog, active, beforePreview, beforeReselect };
}

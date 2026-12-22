import { CancelledError } from "@tanstack/react-query";
import { type RefObject, useCallback } from "react";

import { watchSession } from "../api/client";
import { usePageVisible } from "../ui/usePageVisible";
import { useWindowShown } from "../ui/useWindowShown";

export interface DockerReadWindow {
  shown: boolean;
  canRead: () => boolean;
}

export function useDockerReadWindow(root: RefObject<HTMLDivElement | null>): DockerReadWindow {
  const windowShown = useWindowShown(root);
  const pageShown = usePageVisible();

  // The hook drives lifecycle changes; callbacks can also run before its
  // observer updates React (including on the first mount in a hidden frame).
  const canRead = useCallback(() => {
    const element = root.current;
    return !!element && !document.hidden && !element.closest("[data-window-id]")?.hasAttribute("hidden");
  }, [root]);
  return { shown: windowShown && pageShown, canRead };
}

export async function readWhileShown<T>(
  canRead: () => boolean,
  signal: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
  accept?: (data: T) => void,
): Promise<T> {
  const signedIn = watchSession();
  const check = () => {
    if (!canRead() || !signedIn() || signal.aborted) throw new CancelledError({ revert: true });
  };
  check();
  let value: T;
  try {
    value = await read(signal);
  } finally {
    // Also fence transports that finish after body decoding despite abort.
    check();
  }
  accept?.(value);
  return value;
}

import { CancelledError, QueryClient } from "@tanstack/react-query";
import { type RefObject, useCallback, useEffect, useState } from "react";

import { watchSession } from "../api/client";
import { useWindowShown } from "../ui/useWindowShown";

export interface DockerReadWindow {
  shown: boolean;
  canRead: () => boolean;
}

export function useDockerReadWindow(root: RefObject<HTMLDivElement | null>): DockerReadWindow {
  const windowShown = useWindowShown(root);
  const [pageShown, setPageShown] = useState(() => !document.hidden);
  useEffect(() => {
    const read = () => setPageShown(!document.hidden);
    document.addEventListener("visibilitychange", read);
    read();
    return () => document.removeEventListener("visibilitychange", read);
  }, []);

  // The hook drives lifecycle changes; callbacks can also run before its
  // observer updates React (including on the first mount in a hidden frame).
  const canRead = useCallback(() => {
    const element = root.current;
    return !!element && !document.hidden && !element.closest("[data-window-id]")?.hasAttribute("hidden");
  }, [root]);
  return { shown: windowShown && pageShown, canRead };
}

// Local to a mounted reader: closing it discards this view's query cache.
export function useDockerQueryClient() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }));
  useEffect(() => {
    client.mount();
    return () => client.unmount();
  }, [client]);
  return client;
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
  const value = await read(signal).finally(() => {
    // Also fence transports that finish after body decoding despite abort.
    check();
  });
  check();
  accept?.(value);
  return value;
}

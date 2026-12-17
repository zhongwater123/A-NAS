import { type RefObject, useCallback, useEffect, useState } from "react";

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

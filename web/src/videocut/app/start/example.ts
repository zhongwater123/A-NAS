// 体验示例: a work made of the sample videos (model/example.ts), an ordinary
// draft once made.
import { useEffect, useRef, useState } from "react";

import { sampleFiles } from "../../model/example";
import { failureOf, useAnnounce } from "../shell/announce";
import { useBeginWork } from "../shell/localFiles";

/**
 * Makes a work named name of the sample videos and opens it. Used by the
 * component that offers it, not the page's ViewModel: once that goes, as when
 * a work made elsewhere fills the list, videos still loading make nothing.
 */
export function useExample() {
  const begin = useBeginWork();
  const announce = useAnnounce();
  const [starting, setStarting] = useState(false);
  const loading = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => loading.current?.abort(), []);
  return {
    starting,
    start: async (name: string) => {
      const { signal } = (loading.current = new AbortController());
      setStarting(true);
      try {
        const files = await sampleFiles(signal);
        // begin says itself why it made none.
        if (!signal.aborted) await begin(files, name);
      } catch (error) {
        if (!signal.aborted) announce({ kind: "createFailed", failure: failureOf(error) });
      } finally {
        setStarting(false);
      }
    },
  };
}

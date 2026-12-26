import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { loadImage } from "./ImageSources";

export interface PickedImage {
  url: string;
  image: HTMLImageElement;
}

// A draft owns its local URL from selection through preview, even while decoding.
export function useImageDraft(beforePreview: () => void) {
  const [picked, setPicked] = useState<PickedImage>();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<{ revoke?: () => void }>(undefined);

  const discard = useCallback(() => {
    const previous = active.current;
    active.current = undefined;
    previous?.revoke?.();
  }, []);
  useLayoutEffect(() => discard, [discard]);

  const open = useCallback(
    async (url: string, revoke?: () => void) => {
      discard();
      const draft = { revoke };
      active.current = draft;
      setPicked(undefined);
      setOpening(true);
      setError("");
      try {
        const image = await loadImage(url);
        if (active.current !== draft) return;
        beforePreview();
        setPicked({ url, image });
      } catch {
        if (active.current !== draft) return;
        discard();
        setError("浏览器打不开这张图片。HEIC 等格式可以先放到 NAS 上，再从“NAS 文件”或“相册”里选择。");
      }
      setOpening(false);
    },
    [discard, beforePreview],
  );

  // reset goes back to choosing a picture; message says what was wrong with
  // the one just chosen.
  const reset = (message = "") => {
    discard();
    setPicked(undefined);
    setOpening(false);
    setError(message);
  };

  return { picked, opening, error, setError, open, reset };
}

import { useEffect, useState } from "react";

import { advance, type Report } from "../../lib/generationProgress";

// Local interpolation only. The work query owns polling and the transition
// to the film page, including the first frame.
export function useGenerationProgress({ actual, seconds, halted, slow, uploading }: Report) {
  const [progress, setProgress] = useState(() =>
    advance(undefined, { actual, seconds, halted, slow, uploading }, Date.now()),
  );
  useEffect(() => {
    const tick = () => {
      const now = Date.now();
      setProgress((last) => advance(last, { actual, seconds, halted, slow, uploading }, now));
    };
    tick();
    if (uploading || halted || slow || !seconds) return;
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [actual, seconds, halted, slow, uploading]);
  return progress;
}

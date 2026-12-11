import { type ReactNode, useEffect, useRef, useState } from "react";

const RETRY_AFTER = [1_000, 3_000] as const;

// Key this component by src to reset the retry budget when the image changes.
export function RetryImage({
  src,
  className,
  loading,
  fallback,
}: {
  src: string;
  className?: string;
  loading?: "eager" | "lazy";
  fallback: ReactNode;
}) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const retry = () => {
    setFailed(true);
    const delay = RETRY_AFTER[attempt];
    if (delay === undefined || !src.startsWith("/")) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setAttempt(attempt + 1);
      setFailed(false);
    }, delay);
  };
  if (failed) return fallback;
  const url = attempt > 0 ? `${src}${src.includes("?") ? "&" : "?"}retry=${attempt}` : src;
  return <img src={url} alt="" className={className} loading={loading} onError={retry} />;
}

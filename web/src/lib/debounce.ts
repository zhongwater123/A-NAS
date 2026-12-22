import { useEffect, useState } from "react";

// useDebounced settles typed search text before it becomes a request. The
// value at mount counts as settled unless initial stands in for it.
export function useDebounced<T>(value: T, delay = 300, initial = value): T {
  const [settled, setSettled] = useState(initial);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

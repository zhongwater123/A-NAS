// readInTime only bounds a read in the browser, a slow proxy or body included. Stopping the browser's
// wait does not undo work the server has already done.
export function readInTime<T>(
  read: (signal: AbortSignal) => Promise<T>,
  cancelled: AbortSignal,
  limit: number,
): Promise<T> {
  if (cancelled.aborted) return Promise.reject(cancelled.reason);

  // AbortSignal.any is only available in Safari 17.4 and newer.
  const request = new AbortController();
  const { signal } = request;
  const cancel = () => request.abort(cancelled.reason);
  let clean = () => {};
  return new Promise<T>((resolve, reject) => {
    // Settle here even if a caller is still parsing a response rather than
    // sitting in fetch. A late result must not replace the timeout.
    const stopped = () => reject(signal.reason);
    signal.addEventListener("abort", stopped, { once: true });
    cancelled.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => request.abort(new DOMException("no answer in time", "TimeoutError")), limit);
    clean = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stopped);
      cancelled.removeEventListener("abort", cancel);
    };
    void read(signal).then(resolve, reject);
  }).finally(() => clean());
}

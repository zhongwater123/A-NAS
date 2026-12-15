import { QueryClient, useQuery } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";

import { errorText } from "../api/errorMessages";

export interface SnapshotView<T> {
  data?: T;
  error: string;
  retry: () => void;
}

const interval = 2000;
const snapshotKey = ["snapshot"] as const;

function subscribeToVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

const pageVisible = () => !document.hidden;

// useSnapshot reads a snapshot every two seconds while shown and the page is
// in view; a failed reading keeps the last data and says why. It is a query
// (TanStack Query, #271): one request at a time, and the interval restarts
// when an answer arrives, so a reading slower than two seconds still arrives
// and the next starts two seconds later. A window passes shown from
// useWindowShown, so a minimized one reads nothing.
export function useSnapshot<T>(read: (signal: AbortSignal) => Promise<T>, shown = true): SnapshotView<T> {
  const visible = useSyncExternalStore(subscribeToVisibility, pageVisible);
  const enabled = shown && visible;
  // Each reader has its own client, so no reading outlives what shows it.
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }));
  // Without a QueryClientProvider nothing mounts the client, and an unmounted
  // client does not hear the network come back.
  useEffect(() => {
    client.mount();
    return () => client.unmount();
  }, [client]);
  const query = useQuery(
    {
      queryKey: snapshotKey,
      queryFn: ({ signal }) => read(signal),
      refetchInterval: interval,
      enabled,
      // Reenabling the stale query on visibility change already reads again.
      refetchOnWindowFocus: false,
    },
    client,
  );
  useEffect(() => {
    // Disabling an observer stops its timer but does not cancel its request.
    if (!enabled) void client.cancelQueries({ queryKey: snapshotKey, exact: true });
  }, [client, enabled]);
  return {
    data: query.data,
    error: query.error ? errorText(query.error) : "",
    // A refetch would read even while disabled. The buttons that call this are
    // out of sight then, so a call that comes anyway does nothing.
    retry: () => {
      if (enabled) void query.refetch();
    },
  };
}

// useHistory keeps the last limit distinct snapshots of data, for charts.
export function useHistory<T extends { observedAt: string }>(data: T | undefined, limit = 60): T[] {
  const [history, setHistory] = useState<T[]>([]);
  if (data && history.at(-1)?.observedAt !== data.observedAt) setHistory([...history, data].slice(-limit));
  return history;
}

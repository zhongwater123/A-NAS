import { type QueryClient, useQueries } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";

import { APIError } from "../api/client";
import type { Space } from "../api.generated";

interface Listing<T> {
  items: T[];
  truncated: boolean;
}

type Receipt<T> = ({ kind: "ready" } & Listing<T>) | { kind: "unavailable" };

export interface FindScope {
  client: QueryClient;
  userId: string;
  spaces: Space[];
  sameSession: () => boolean;
  // Only a read from the revision that follows a confirmed restore may
  // say what is still missing from this space.
  revision: (spaceId: string) => number;
}

export interface FindProgress {
  expired: boolean;
  pending: Space[];
  unavailable: Space[];
  failed: Array<{ space: Space; reason: unknown }>;
  completed: number;
  retry: () => void;
}

// Each mounted search or comparison owns a separate reader. The window's
// QueryClient deduplicates attempts and aborts a request losing its observer.
export function useFindReads<T extends { path: string }>(
  { client, userId, spaces, sameSession, revision }: FindScope,
  load: (spaceId: string, signal: AbortSignal) => Promise<Listing<T>>,
  debounce = 0,
) {
  const reader = useId();
  const [expired, setExpired] = useState(false);
  const [started, setStarted] = useState(debounce === 0);
  useEffect(() => {
    if (!debounce) return;
    const timer = window.setTimeout(() => setStarted(true), debounce);
    return () => window.clearTimeout(timer);
  }, [debounce]);

  const retired = expired || !sameSession();
  const reads = useQueries(
    {
      queries: retired
        ? []
        : spaces.map(({ id }) => ({
            queryKey: ["backup", "find", userId, reader, id, revision(id)],
            enabled: started,
            staleTime: Infinity,
            gcTime: 0,
            retry: false,
            // A NAS on the LAN can answer when the browser reports offline.
            networkMode: "always" as const,
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
            queryFn: async ({ signal }: { signal: AbortSignal }): Promise<Receipt<T>> => {
              if (!sameSession()) return { kind: "unavailable" };
              try {
                const result = await load(id, signal);
                signal.throwIfAborted();
                if (!sameSession()) return { kind: "unavailable" };
                const seen = new Set<string>();
                // Retries cannot accumulate duplicates. The same path in
                // another space is still a separate match.
                const items = result.items.filter(({ path }) => {
                  if (seen.has(path)) return false;
                  seen.add(path);
                  return true;
                });
                return { kind: "ready", items, truncated: result.truncated };
              } catch (error) {
                signal.throwIfAborted();
                if (!sameSession()) return { kind: "unavailable" };
                if (error instanceof APIError) {
                  if (error.status === 401) setExpired(true);
                  if (error.status === 401 || error.status === 403 || error.status === 404) {
                    return { kind: "unavailable" };
                  }
                }
                throw error;
              }
            },
          })),
    },
    client,
  );

  const pending: Space[] = [];
  const unavailable: Space[] = [];
  const failed: FindProgress["failed"] = [];
  const items: Array<{ space: Space; item: T }> = [];
  let completed = 0;
  let truncated = false;
  for (const [index, read] of reads.entries()) {
    const space = spaces[index];
    if (read.isFetching || read.isPending) pending.push(space);
    if (read.data?.kind === "unavailable") unavailable.push(space);
    if (read.isError && !read.isFetching) failed.push({ space, reason: read.error });
    if (read.data?.kind === "ready") {
      completed += 1;
      truncated ||= read.data.truncated;
      for (const item of read.data.items) items.push({ space, item });
    }
  }
  const progress: FindProgress = {
    expired: retired,
    pending,
    unavailable,
    failed,
    completed,
    retry: () => {
      if (!sameSession()) return;
      for (const read of reads) {
        if (read.isError && !read.isFetching) void read.refetch({ cancelRefetch: false });
      }
    },
  };
  return { items, truncated, progress };
}

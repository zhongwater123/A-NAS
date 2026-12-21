import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useCallback } from "react";

import { APIError } from "../api/client";
import type { PendingMusicRead } from "./context";

export const openingKeys = (attempt: number) => ["music", "opening", attempt] as const;

// One opening snapshot per resource and account. After it arrives, existing
// edits write to the same snapshot rather than racing a background refetch.
export function useOpeningResource<T>(
  client: QueryClient,
  attempt: number,
  name: string,
  read: (signal: AbortSignal) => Promise<T>,
  enabled: boolean,
  sessionActive: () => boolean,
) {
  const queryKey = [...openingKeys(attempt), name];
  const query = useQuery(
    {
      queryKey,
      enabled,
      staleTime: Infinity,
      structuralSharing: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      queryFn: async ({ signal }) => {
        if (!sessionActive()) throw new DOMException("session changed", "AbortError");
        const result = await read(signal).finally(() => {
          if (!sessionActive()) throw new DOMException("session changed", "AbortError");
        });
        signal.throwIfAborted();
        if (result == null) throw new APIError(200, "malformed_response");
        return result;
      },
    },
    client,
  );

  const update = useCallback(
    (change: (current: T) => T) =>
      sessionActive() &&
      client.setQueryData<T>([...openingKeys(attempt), name], (current) =>
        current === undefined ? undefined : change(current),
      ) !== undefined,
    [client, attempt, name, sessionActive],
  );
  const cancel = useCallback(
    () => void client.cancelQueries({ queryKey: [...openingKeys(attempt), name], exact: true }),
    [client, attempt, name],
  );
  const pending: PendingMusicRead = {
    failed: enabled && query.isError,
    retry: () => {
      if (enabled && sessionActive()) void query.refetch();
    },
  };
  return { data: query.data, pending, update, cancel, queryKey };
}

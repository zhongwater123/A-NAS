import { QueryClient, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { APIError } from "../api/client";
import { listAlbums, type PhotoAlbum, type PhotoLibrary } from "./api";
import { messageOf } from "./model";

export interface AlbumList {
  available: boolean;
  albums?: PhotoAlbum[];
  error: string;
  fetching: boolean;
  retry: () => void;
}

type AlbumRead = { albums: PhotoAlbum[]; unavailable?: never } | { albums?: never; unavailable: APIError };

async function readAlbums(libraryId: string, signal: AbortSignal): Promise<AlbumRead> {
  try {
    return { albums: await listAlbums(libraryId, signal) };
  } catch (error) {
    // A rejected/missing library replaces the successful snapshot. If the
    // next read is still pending or fails, it cannot revive that snapshot.
    if (error instanceof APIError && error.status >= 400 && !transient(error)) return { unavailable: error };
    throw error;
  }
}

// transient errors may pass, so they say nothing about the library: a timed
// out request and too many of them (408, 429) are such, unlike other 4xx.
function transient(error: unknown): boolean {
  return (
    error instanceof APIError &&
    (error.code === "network_error" || error.status >= 500 || error.status === 408 || error.status === 429)
  );
}

// Only the visible sidebar or album overview observes the effective library,
// and both use this same read. Its data is local to this Photos window.
export function useAlbumList(
  userId: string,
  library: PhotoLibrary | undefined,
  revision: number,
  overview: boolean,
): AlbumList {
  const [queries] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            gcTime: 0,
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
            networkMode: "always",
          },
        },
      }),
  );
  const libraryId = library?.id ?? "";
  const grant = library?.viewing?.grantId;
  // Opening the overview used to recheck a temporary viewing grant. Keep
  // that fresh read: on entry both surfaces wait for it, not the sidebar's list.
  const grantSurface = library?.viewing ? (overview ? "overview" : "sidebar") : undefined;
  const queryKey = useMemo(
    () => ["photos", "albums", userId, libraryId, grant, grantSurface] as const,
    [userId, libraryId, grant, grantSurface],
  );
  const result = useQuery(
    { queryKey, enabled: Boolean(libraryId), queryFn: ({ signal }) => readAlbums(libraryId, signal) },
    queries,
  );
  const last = useRef({ queryKey, revision });
  useEffect(() => {
    const previous = last.current;
    last.current = { queryKey, revision };
    if (!libraryId || previous.queryKey !== queryKey || previous.revision === revision) return;
    // The existing mutation refresh may arrive before an initial read has
    // finished. Cancel just that read before asking for confirmed data.
    void queries.cancelQueries({ queryKey, exact: true });
    void queries.invalidateQueries({ queryKey, exact: true });
  }, [libraryId, queries, queryKey, revision]);
  const error = result.error ?? result.data?.unavailable;
  const displayAlbums = grantSurface ? !error && !result.isFetching : !error || transient(error);
  return {
    available: Boolean(libraryId),
    albums: displayAlbums ? result.data?.albums : undefined,
    error: error ? messageOf(error) : "",
    fetching: result.isFetching,
    retry: () => void result.refetch(),
  };
}

import { CancelledError, type InfiniteData, QueryClient, useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import { APIError, watchSession } from "../api/client";
import { type ErrorDomain, errorText } from "../api/errorMessages";
import type { PhotoAsset, PhotoPage } from "./api";

interface Failure {
  kind: "retry" | "restart" | "unavailable" | "login";
  cursor: string;
  message: string;
}

interface Options {
  refreshKey: number;
  load: (cursor: string, signal: AbortSignal) => Promise<PhotoPage>;
  onPage?: (page: PhotoPage, first: boolean) => void;
  onError?: (message: string, initial: boolean) => void;
  onRetire?: () => void;
  errorDomain: ErrorDomain;
}

type Pages = InfiniteData<PhotoPage, string>;

interface Presentation {
  epoch: number;
  accepted: Pages;
  assets: PhotoAsset[];
}

const listMessage = (code: string) => errorText(new APIError(0, code), "photoList");

function failureOf(error: unknown, cursor: string, domain: ErrorDomain): Failure {
  if (error instanceof APIError) {
    if (error.status === 401) return { kind: "login", cursor, message: listMessage("authentication_required") };
    if (error.status === 403) return { kind: "unavailable", cursor, message: listMessage("forbidden") };
    if (error.status === 404) {
      if (domain === "imageSearch" && error.code === "search_expired")
        return { kind: "restart", cursor, message: errorText(error, domain) };
      return { kind: "unavailable", cursor, message: listMessage("not_found") };
    }
    if (error.status === 400 && error.code === "invalid_cursor" && cursor)
      return { kind: "restart", cursor, message: listMessage("invalid_cursor") };
  }
  return { kind: "retry", cursor, message: errorText(error, domain) || listMessage("read_interrupted") };
}

// Query owns the pages. Their presentation can keep a ready thumbnail
// across append, and is the fallback only while a fresh first page is pending
// or failed transiently. It never supplies a cursor or a count.
function present(accepted: Pages, epoch: number, old: Presentation | undefined): Presentation {
  const prefix = old?.epoch === epoch && old.accepted.pages.every((page, i) => page === accepted.pages[i]);
  const previous = prefix ? old.assets : undefined;
  const ids = new Set(previous?.map((asset) => asset.id));
  const added = accepted.pages.slice(prefix ? old.accepted.pages.length : 0).flatMap((page) =>
    page.items.filter((asset) => {
      if (ids.has(asset.id)) return false;
      ids.add(asset.id);
      return true;
    }),
  );
  const assets = previous ? (added.length ? [...previous, ...added] : previous) : added;
  return { epoch, accepted, assets };
}

// listKey already keys the owning grid. A new epoch asks for the first page,
// rather than refetching all of an InfiniteQuery's previously loaded pages.
export function useAssetPages(options: Options) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            gcTime: 0,
            retry: false,
            staleTime: Infinity,
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
            networkMode: "always",
          },
        },
      }),
  );
  const [requested, setRequested] = useState({ refreshKey: options.refreshKey, epoch: 0 });
  const epoch = requested.epoch + Number(requested.refreshKey !== options.refreshKey);
  if (epoch !== requested.epoch) setRequested({ refreshKey: options.refreshKey, epoch });

  const scope = useMemo(() => ({ key: ["photos", "asset-pages", epoch] as const, signedIn: watchSession() }), [epoch]);
  const read = useInfiniteQuery<PhotoPage, Error, Pages, typeof scope.key, string>(
    {
      queryKey: scope.key,
      initialPageParam: "",
      getNextPageParam: (page) => page.next || undefined,
      queryFn: async ({ pageParam, signal }) => {
        // A visit replaced before the subscription settles (including
        // StrictMode) should not have sent even its first read.
        await Promise.resolve();
        signal.throwIfAborted();
        if (!scope.signedIn()) throw new CancelledError({ revert: true });
        const page = await options.load(pageParam, signal);
        signal.throwIfAborted();
        if (!scope.signedIn()) throw new CancelledError({ revert: true });
        // Consumers include distinct search envelopes. Check the shared
        // pagination fields before the result can masquerade as complete.
        if (
          !Array.isArray(page?.items) ||
          page.items.some((asset) => typeof asset?.id !== "string") ||
          (page.next !== undefined && typeof page.next !== "string")
        )
          throw new APIError(0, "malformed_response");
        const used = client.getQueryData<Pages>(scope.key)?.pageParams;
        if (page.next && (page.next === pageParam || used?.includes(page.next)))
          throw new APIError(400, "invalid_cursor");
        return page;
      },
    },
    client,
  );

  const nextCursor = read.data?.pages.at(-1)?.next;
  const signedIn = scope.signedIn();
  const failure = useMemo(
    () =>
      signedIn && read.error && !read.isFetching
        ? failureOf(read.error, nextCursor || "", options.errorDomain)
        : undefined,
    [read.error, read.isFetching, nextCursor, options.errorDomain, signedIn],
  );
  const unavailable = failure?.kind === "unavailable" || failure?.kind === "login";
  const retired = unavailable || !signedIn;
  const [display, setDisplay] = useState<Presentation>();
  if (retired) {
    if (display) setDisplay(undefined);
  } else if (read.data && display?.accepted !== read.data) {
    setDisplay(present(read.data, epoch, display));
  }
  const assets = retired ? undefined : display?.assets;
  const setAssets = (update: (rows: PhotoAsset[] | undefined) => PhotoAsset[] | undefined) => {
    if (!scope.signedIn()) return;
    setDisplay((current) => {
      if (!current) return current;
      const assets = update(current.assets);
      return assets && assets !== current.assets ? { ...current, assets } : current;
    });
  };

  const lastPageNotice = useRef<{ epoch: number; count: number }>(undefined);
  const lastFailureNotice = useRef<Failure>(undefined);
  const pageAccepted = useEffectEvent((page: PhotoPage, first: boolean) => options.onPage?.(page, first));
  const readFailed = useEffectEvent((failure: Failure, unavailable: boolean) => {
    if (unavailable) options.onRetire?.();
    options.onError?.(failure.message, unavailable || assets === undefined);
  });
  useEffect(() => {
    if (!read.data || retired || !scope.signedIn()) return;
    const notified = lastPageNotice.current;
    const start = notified?.epoch === epoch ? notified.count : 0;
    const pages = read.data.pages;
    lastPageNotice.current = { epoch, count: pages.length };
    for (let i = start; i < pages.length; i++) pageAccepted(pages[i], i === 0);
  }, [read.data, retired, epoch, scope]);
  useEffect(() => {
    if (!failure || lastFailureNotice.current === failure || !scope.signedIn()) return;
    lastFailureNotice.current = failure;
    readFailed(failure, unavailable);
  }, [failure, unavailable, scope]);

  const loadNext = () => {
    if (scope.signedIn()) void read.fetchNextPage({ cancelRefetch: false });
  };
  const retry =
    failure && failure.kind !== "login"
      ? () => {
          if (!scope.signedIn()) return;
          if (failure.kind !== "retry") setRequested({ refreshKey: options.refreshKey, epoch: epoch + 1 });
          else if (failure.cursor) loadNext();
          else void read.refetch({ cancelRefetch: false });
        }
      : undefined;
  return {
    assets,
    setAssets,
    complete: !failure && !retired && Boolean(read.data) && !nextCursor,
    // Empty or overlapping pages can advance without changing any visible row.
    footer: assets !== undefined && nextCursor ? `more:${epoch}:${JSON.stringify(nextCursor)}` : undefined,
    refreshing: read.isFetching && !read.data && assets !== undefined,
    failure,
    retry,
    next: !read.isFetching && !failure && !retired ? nextCursor : undefined,
    loadNext,
  };
}

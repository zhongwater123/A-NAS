import { type InfiniteData, QueryCache, useInfiniteQuery } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import { APIError, watchSession } from "../api/client";
import { type FamilyRecord, type FamilyRecordPage, familyError, listRecords } from "./api";
import { familyQueryClient } from "./queries";

type Page = FamilyRecordPage & { revision: number };
type History = InfiniteData<Page, string>;
type Patch = (record: FamilyRecord) => FamilyRecord | undefined;

function denied(error: unknown) {
  return error instanceof APIError && (error.status === 401 || error.status === 403 || error.status === 404);
}

function nextCursor(page: Page, pageParams: readonly unknown[]) {
  return page.next && !pageParams.includes(page.next) ? page.next : undefined;
}

// A timeline's cache belongs to a mounted board and one account/channel.
// TanStack replays the existing number of pages in order, starting at the
// first page and following the cursor each fresh reply supplies.
export function useTimelineRead(userId: string, babyId: string, version: number) {
  const [queries] = useState(() =>
    familyQueryClient(
      new QueryCache({
        onError(error, query) {
          // A later transport failure must not bring back the denied history.
          if (denied(error)) query.setState({ data: undefined, dataUpdatedAt: 0 });
        },
      }),
    ),
  );
  const filter = useMemo(() => ({ queryKey: ["family", "timeline", userId, babyId], exact: true }), [userId, babyId]);
  const [sameSession] = useState(watchSession);
  const revision = useRef(version);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const list = useInfiniteQuery(
    {
      queryKey: filter.queryKey,
      initialPageParam: "",
      queryFn: async ({ pageParam, signal }): Promise<Page> => {
        const reading = revision.current;
        if (!sameSession()) throw new APIError(401, "authentication_required");
        const page = await listRecords(babyId, pageParam, undefined, signal);
        if (!sameSession()) throw new APIError(401, "authentication_required");
        return { ...page, revision: reading };
      },
      getNextPageParam: (page, _pages, _from, pageParams) => nextCursor(page, pageParams),
    },
    queries,
  );

  useLayoutEffect(() => {
    const view = new AbortController();
    lifetime.current = view;
    return () => view.abort();
  }, []);

  const refresh = useCallback(async () => {
    const view = lifetime.current;
    if (!view || view.signal.aborted || !sameSession()) return;
    // A next page already in flight captured the old chain. Even a cold
    // first request can be older than the write that just finished.
    await queries.cancelQueries(filter);
    if (!view.signal.aborted && sameSession()) {
      await queries.refetchQueries({ ...filter, type: "active" }, { cancelRefetch: false });
    }
  }, [filter, queries, sameSession]);

  useLayoutEffect(() => {
    if (revision.current === version) return;
    revision.current = version;
    if (!denied(queries.getQueryState(filter.queryKey)?.error)) void refresh();
  }, [filter, queries, refresh, version]);

  const records = useMemo(() => {
    if (!list.data || denied(list.error)) return undefined;
    const seen = new Set<string>();
    return list.data.pages.flatMap((page) =>
      page.records.filter((record) => {
        if (seen.has(record.id)) return false;
        seen.add(record.id);
        return true;
      }),
    );
  }, [list.data, list.error]);

  const stale = list.data !== undefined && list.data.pages[0]?.revision !== version;
  const last = list.data?.pages.at(-1);
  const loop = last?.next && list.data?.pageParams.includes(last.next);
  const error = list.error ? familyError(list.error) : loop ? "服务返回的下一页不正确。" : "";
  const blocked = list.isFetching || stale || Boolean(error);
  const olderError = list.isFetchNextPageError && !stale && !denied(list.error);

  const more = () => {
    if (!blocked && list.hasNextPage && sameSession()) void list.fetchNextPage({ cancelRefetch: false });
  };

  const retry = () => {
    if (list.isFetching || denied(list.error) || !sameSession()) return;
    if (olderError) void list.fetchNextPage({ cancelRefetch: false });
    else void refresh();
  };

  const amend = (id: string, patch: Patch, stage: "preview" | "settled" | "deleted") => {
    const view = lifetime.current;
    const entry = queries.getQueryCache().find<History>(filter);
    if (!view || view.signal.aborted || !entry?.state.data || denied(entry.state.error) || !sameSession()) return;
    const fetching = entry.state.fetchStatus === "fetching" && stage !== "preview";
    const continuing = fetching && entry.state.fetchMeta?.fetchMore?.direction === "forward";
    // A fetch can publish captured pages. Retire it before applying a
    // confirmed edit to the current record, never adding a vanished record.
    if (fetching) void queries.cancelQueries(filter);
    const data = entry.state.data;
    if (!data || denied(entry.state.error)) return;
    entry.setState({
      data: {
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          records: page.records.flatMap((record) => {
            const next = record.id === id ? patch(record) : record;
            return next ? [next] : [];
          }),
        })),
      },
    });
    // A deletion already advances the channel's version. For other
    // confirmed receipts, only restart the read that had to be canceled.
    if (fetching && stage === "settled") {
      if (continuing && data.pages[0]?.revision === revision.current) void list.fetchNextPage({ cancelRefetch: false });
      else void refresh();
    }
  };

  return {
    records,
    error,
    denied: denied(list.error),
    olderError,
    stale,
    blocked,
    busy: list.isFetching,
    hasOlder: list.hasNextPage && !stale,
    more,
    retry,
    amend,
    sameSession,
  };
}

import { QueryCache, QueryClient, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { APIError, watchSession } from "../api/client";
import { errorText } from "../api/errorMessages";
import type { Session, StoragePlan, Volume } from "../api.generated";
import { readSettingsVolumes } from "./volumeApi";

export interface VolumesView {
  items?: Volume[];
  readAt: number;
  historical: boolean;
  error: string;
  refresh: () => Promise<void>;
}

const volumeReadLimit = 30_000;

function readVolumesInTime(signal: AbortSignal): Promise<Volume[]> {
  signal.throwIfAborted();
  // The normal Host state request has a 3s limit. This only bounds the
  // browser's wait, including a slow proxy or response body, not Host work.
  return new Promise((resolve, reject) => {
    const request = new AbortController();
    const stop = (error: unknown) => {
      reject(error);
      request.abort(error);
      cleanup();
    };
    const cancel = () => stop(signal.reason);
    const timer = window.setTimeout(() => stop(new APIError(0, "volume_read_timeout")), volumeReadLimit);
    const cleanup = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    };
    signal.addEventListener("abort", cancel, { once: true });
    void readSettingsVolumes(request.signal).then(resolve, reject).finally(cleanup);
  });
}

function denied(error: unknown) {
  return error instanceof APIError && (error.status === 401 || error.status === 403);
}

function pollEvery(items?: Volume[]) {
  const moving = items?.find((volume) => volume.conversion || volume.spread);
  const conversion = moving?.conversion?.state ?? moving?.spread?.state;
  const restoring = items?.some((volume) => volume.restoring);
  return conversion === "running" ? 5000 : restoring ? 15_000 : conversion ? 30_000 : false;
}

function subscribeToVisibility(change: () => void) {
  document.addEventListener("visibilitychange", change);
  return () => document.removeEventListener("visibilitychange", change);
}

const visible = () => !document.hidden;

// Settings shares one volume reading between its overview and storage pages.
// Polls join a slow read. Manual refresh and a new plan state must take a new
// reading, even while the first one is pending with no data in the cache.
export function useVolumes(plan?: Pick<StoragePlan, "id" | "state">, session?: Session, shown = true): VolumesView {
  const pageVisible = useSyncExternalStore(subscribeToVisibility, visible);
  const enabled = shown && pageVisible;
  const [cache] = useState(
    () =>
      new QueryClient({
        queryCache: new QueryCache({
          onError(error, query) {
            // A later transient error must not show data from before an
            // access refusal. Keep the refusal but forget the old data.
            if (denied(error)) query.setState({ data: undefined, dataUpdatedAt: 0 });
          },
        }),
      }),
  );
  const account = session?.user.id;
  const role = session?.user.role;
  const credential = session?.csrfToken;
  const planId = plan?.id;
  const planState = plan?.state;
  const [scope, setScope] = useState(() => ({
    account,
    role,
    credential,
    generation: 0,
    matches: watchSession(),
    enabled,
    planId,
    planState,
    revision: 0,
  }));
  const accountChanged = scope.account !== account || scope.role !== role || scope.credential !== credential;
  if (accountChanged || scope.enabled !== enabled || scope.planId !== planId || scope.planState !== planState) {
    // Only a local sequence, never the credential, goes into the query key.
    setScope({
      account,
      role,
      credential,
      generation: scope.generation + Number(accountChanged),
      matches: accountChanged ? watchSession() : scope.matches,
      enabled,
      planId,
      planState,
      revision: scope.revision + 1,
    });
  }
  const { generation, matches, revision } = scope;
  const filter = useMemo(() => ({ queryKey: ["settings-volumes", generation], exact: true }), [generation]);
  const query = useQuery(
    {
      queryKey: filter.queryKey,
      queryFn: async ({ signal }) => {
        if (!matches()) throw new APIError(401, "authentication_required");
        const items = await readVolumesInTime(signal);
        if (!matches()) throw new APIError(401, "authentication_required");
        return { items, revision };
      },
      enabled,
      gcTime: 0,
      networkMode: "always",
      retry: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
      refetchInterval: ({ state }) => (denied(state.error) ? false : pollEvery(state.data?.items)),
    },
    cache,
  );
  const view = useMemo(() => ({ enabled, filter, revision }), [enabled, filter, revision]);
  const liveView = useRef<typeof view | undefined>(undefined);
  useLayoutEffect(() => {
    liveView.current = view.enabled ? view : undefined;
    return () => {
      liveView.current = undefined;
    };
  }, [view]);
  const refresh = useCallback(async () => {
    if (liveView.current !== view || !matches()) return;
    await cache.cancelQueries(view.filter);
    // A conversion can finish after the view that started it is gone. Its
    // old callback, or a refresh interrupted by leaving, must stay retired.
    if (liveView.current === view && matches()) {
      await cache.refetchQueries({ ...view.filter, type: "active" }, { cancelRefetch: false });
    }
  }, [cache, matches, view]);

  const observed = useRef({ enabled, generation, revision });
  useEffect(() => {
    const previous = observed.current;
    observed.current = { enabled, generation, revision };
    if (!enabled) void cache.cancelQueries(filter);
    else if (previous.enabled && previous.generation === generation && previous.revision !== revision) {
      void refresh();
    }
  }, [cache, enabled, filter, generation, refresh, revision]);

  const data = denied(query.error) ? undefined : query.data;
  return {
    items: data?.items,
    readAt: data ? query.dataUpdatedAt : 0,
    historical: data !== undefined && (query.isError || data.revision !== revision),
    error:
      query.error instanceof APIError && query.error.code === "volume_read_timeout"
        ? "读取数据卷超时。"
        : query.isError
          ? errorText(query.error)
          : "",
    refresh,
  };
}

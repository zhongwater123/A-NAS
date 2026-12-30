import { hashKey, QueryClient, QueryObserver } from "@tanstack/react-query";
import { useEffectEvent, useLayoutEffect, useRef } from "react";

import { APIError, watchSession } from "../api/client";
import { getPhoto, type PhotoAsset } from "./api";

const interval = 3000;
const maxChecks = 20;
const maxReading = 8;
// Don't let a slow request occupy every place in the queue indefinitely.
const readLimit = 9000;

export const isStillPhoto = (asset: PhotoAsset) => !asset.video && asset.mediaType.startsWith("image/");

interface Outcome {
  libraryId: string;
  thumbnail: Exclude<PhotoAsset["thumbnail"], "pending">;
}
export type ThumbnailStates = ReadonlyMap<string, Outcome>;

// A details read is only a thumbnail receipt here, not a new listing. For
// example a rename or a trash operation may have updated the asset since it
// was requested.
export function applyThumbnailStates(assets: PhotoAsset[], checked: ThumbnailStates) {
  let changed = false;
  const next = assets.map((asset) => {
    const result = checked.get(asset.id);
    if (!result || result.libraryId !== asset.libraryId || asset.thumbnail !== "pending" || !isStillPhoto(asset))
      return asset;
    changed = true;
    return { ...asset, thumbnail: result.thumbnail };
  });
  return changed ? next : assets;
}

export interface ThumbnailTarget {
  asset: PhotoAsset;
  foreground: boolean;
}

interface Target {
  readonly libraryId: string;
  foreground: boolean;
}

type Receipt = { id: string; target: Target; result: Outcome };

const receipts = ["still-photo-thumbnail"] as const;
const receiptKey = (id: string, libraryId: string) => [...receipts, id, libraryId] as const;

// Query may cancel a receipt before the underlying transport has released
// it. This is only physical admission, shared across departing/new
// scrollers, not a cache or an alternate request lifecycle.
const leased = new Set<string>();
// A still-photo picker and the grid behind it can both be visible. Give
// eligible scrollers turns at the shared admission limit.
const turns = new Set<symbol>();

async function readThumbnail(id: string, libraryId: string, querySignal: AbortSignal): Promise<Outcome | null> {
  querySignal.throwIfAborted();
  const transfer = new AbortController();
  const cancel = () => {
    window.clearTimeout(timeout);
    transfer.abort();
  };
  const timeout = window.setTimeout(cancel, readLimit);
  querySignal.addEventListener("abort", cancel, { once: true });
  try {
    const received = await getPhoto(id, transfer.signal);
    transfer.signal.throwIfAborted();
    return received?.id === id &&
      received.libraryId === libraryId &&
      (received.thumbnail === "ready" || received.thumbnail === "failed")
      ? { libraryId, thumbnail: received.thumbnail }
      : null;
  } catch (error) {
    transfer.signal.throwIfAborted();
    throw error;
  } finally {
    window.clearTimeout(timeout);
    querySignal.removeEventListener("abort", cancel);
  }
}

function photoChecks(onSettled: (states: ThumbnailStates) => void) {
  const sameSession = watchSession();
  const turn = Symbol();
  const queries = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Infinity,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        networkMode: "always",
      },
    },
  });
  const wanted = new Map<string, Target>();
  const drained: Receipt[] = [];
  let scope: string | undefined;
  let frame: number | undefined;
  let retired = false;
  let signedOut = false;

  const canRead = () => !retired && !signedOut && sameSession() && !document.hidden;
  const alarm = {
    queryKey: ["nearby-thumbnail-round"] as const,
    // The observer drives admission on its interval. Each admitted photo
    // has its own query, so a slow photo does not delay the next round.
    queryFn: check,
    initialData: 0,
    staleTime: Infinity,
    refetchOnMount: false,
    refetchInterval: interval,
  };
  const clock = new QueryObserver(queries, { ...alarm, enabled: false });
  queries.mount();
  const stopClock = clock.subscribe(() => undefined);

  function withdrawReads() {
    discardReceipts();
    queries.removeQueries({ queryKey: receipts });
  }

  function candidates() {
    return Array.from(wanted, ([id, target]) => {
      const key = receiptKey(id, target.libraryId);
      const state = queries.getQueryState<Outcome | null>(key);
      const attempts = (state?.dataUpdateCount ?? 0) + (state?.errorUpdateCount ?? 0);
      const last = Math.max(state?.dataUpdatedAt ?? 0, state?.errorUpdatedAt ?? 0);
      return { id, target, key, attempts, last, state };
    }).filter(({ attempts, state }) => attempts < maxChecks && !state?.data);
  }

  function plan() {
    if (retired) return;
    if (!signedOut && !sameSession()) {
      signedOut = true;
      withdrawReads();
    }
    const enabled = canRead() && candidates().length > 0;
    if (enabled) turns.add(turn);
    else turns.delete(turn);
    if (clock.options.enabled !== enabled) clock.setOptions({ ...alarm, enabled });
  }

  function start({ id, target, key }: ReturnType<typeof candidates>[number]) {
    leased.add(id);
    let enteredTransport = false;
    void queries
      .query({
        queryKey: key,
        queryFn: ({ signal }) => {
          enteredTransport = true;
          return readThumbnail(id, target.libraryId, signal).finally(() => leased.delete(id));
        },
      })
      .then(
        (result) => {
          if (result && canRead() && wanted.get(id) === target) {
            drained.push({ id, target, result });
            frame ??= window.requestAnimationFrame(publish);
          }
        },
        (error) => {
          // The common API client ends authentication. Quiesce this queue
          // until its window leaves, including when the shell hasn't left yet.
          if (canRead() && wanted.get(id) === target && error instanceof APIError && error.status === 401) {
            signedOut = true;
            withdrawReads();
          }
        },
      )
      .finally(() => {
        // If Query did not run the function (for example, retired before
        // starting it), there is no underlying transport to wait for.
        if (!enteredTransport) leased.delete(id);
        plan();
      });
  }

  function check() {
    if (!canRead()) {
      plan();
      return 0;
    }
    if (leased.size >= maxReading || turns.values().next().value !== turn) return 0;
    turns.delete(turn);
    turns.add(turn);
    const batch = candidates()
      .filter(({ id, state }) => !leased.has(id) && state?.fetchStatus !== "fetching")
      .sort(
        (a, b) =>
          a.attempts - b.attempts || Number(b.target.foreground) - Number(a.target.foreground) || a.last - b.last,
      )
      .slice(0, maxReading - leased.size);
    for (const candidate of batch) start(candidate);
    return 0;
  }

  // Several detail replies can finish in different turns in one frame. Apply
  // them together instead of relaying a new 2,000-row layout for every reply.
  function publish() {
    frame = undefined;
    const results = drained.splice(0);
    if (!canRead()) return;
    const ready = new Map<string, Outcome>();
    for (const { id, target, result } of results) if (wanted.get(id) === target) ready.set(id, result);
    if (ready.size) onSettled(ready);
  }

  function discardReceipts() {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    drained.length = 0;
  }

  function visibility() {
    if (document.hidden) {
      withdrawReads();
      // A new visible occurrence has its own Query budget, and no paused
      // receipt can apply to it even if Hide and Show arrive together.
      for (const [id, target] of wanted) wanted.set(id, { ...target });
    }
    plan();
  }

  return {
    show(key: string | undefined, assets: ThumbnailTarget[]) {
      if (key !== scope) {
        wanted.clear();
        withdrawReads();
        signedOut = false;
        scope = key;
        // The new scope starts its own interval and rejoins at the back.
        turns.delete(turn);
        if (clock.options.enabled) clock.setOptions({ ...alarm, enabled: false });
      }
      const inView = new Map<string, ThumbnailTarget>();
      if (key !== undefined)
        for (const target of assets) {
          const { asset } = target;
          if (isStillPhoto(asset) && asset.thumbnail === "pending" && (!inView.has(asset.id) || target.foreground))
            inView.set(asset.id, target);
        }
      for (const [id, target] of wanted) {
        const interest = inView.get(id);
        if (interest?.asset.libraryId === target.libraryId) {
          target.foreground = interest.foreground;
          continue;
        }
        wanted.delete(id);
        // removeQueries would compare every cached key, for each tile leaving.
        const query = queries.getQueryCache().get(hashKey(receiptKey(id, target.libraryId)));
        if (query) queries.getQueryCache().remove(query);
      }
      for (const [id, target] of inView)
        if (!wanted.has(id)) wanted.set(id, { libraryId: target.asset.libraryId, foreground: target.foreground });
      if (!wanted.size) discardReceipts();
      plan();
    },
    visibility,
    stop() {
      retired = true;
      turns.delete(turn);
      wanted.clear();
      discardReceipts();
      stopClock();
      queries.clear();
      queries.unmount();
    },
  };
}

export function useNearbyThumbnails(
  key: string | undefined,
  assets: ThumbnailTarget[],
  onSettled?: (states: ThumbnailStates) => void,
) {
  const checks = useRef<ReturnType<typeof photoChecks>>(undefined);
  const report = useEffectEvent((states: ThumbnailStates) => onSettled?.(states));
  useLayoutEffect(() => {
    const polling = photoChecks((states) => report(states));
    checks.current = polling;
    document.addEventListener("visibilitychange", polling.visibility);
    return () => {
      document.removeEventListener("visibilitychange", polling.visibility);
      polling.stop();
    };
  }, []);
  useLayoutEffect(() => checks.current?.show(key, assets), [key, assets]);
}

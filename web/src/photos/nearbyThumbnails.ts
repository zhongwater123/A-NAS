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

interface Try {
  readonly libraryId: string;
  foreground: boolean;
  checks: number;
  done: boolean;
}

type Receipt = { id: string; photo: Try; result: Outcome };

function photoChecks(onSettled: (states: ThumbnailStates) => void) {
  const sameSession = watchSession();
  const near = new Map<string, Try>();
  const active = new Map<string, () => void>();
  const drained: Receipt[] = [];
  let scope: string | undefined;
  let timer: number | undefined;
  let frame: number | undefined;
  let retired = false;
  let signedOut = false;

  function stopReading() {
    for (const cancel of active.values()) cancel();
  }

  function plan() {
    const waiting =
      !retired &&
      !signedOut &&
      sameSession() &&
      !document.hidden &&
      [...near.values()].some((photo) => !photo.done && photo.checks < maxChecks);
    if (waiting) {
      timer ??= window.setInterval(check, interval);
    } else {
      window.clearInterval(timer);
      timer = undefined;
    }
  }

  async function read(id: string, photo: Try): Promise<Receipt | undefined> {
    photo.checks++;
    const controller = new AbortController();
    const { signal } = controller;
    const timeout = window.setTimeout(() => controller.abort(), readLimit);
    active.set(id, () => {
      window.clearTimeout(timeout);
      controller.abort();
    });
    try {
      const received = await getPhoto(id, signal);
      if (
        !signal.aborted &&
        sameSession() &&
        near.get(id) === photo &&
        received?.id === id &&
        received.libraryId === photo.libraryId &&
        (received.thumbnail === "ready" || received.thumbnail === "failed")
      ) {
        photo.done = true;
        return { id, photo, result: { libraryId: photo.libraryId, thumbnail: received.thumbnail } };
      }
    } catch (error) {
      // The API client already ends the session. Don't start more reads
      // while the signed-out desktop is taking this grid down.
      if (!signal.aborted && error instanceof APIError && error.status === 401) {
        signedOut = true;
        stopReading();
      }
    } finally {
      window.clearTimeout(timeout);
      active.delete(id);
    }
  }

  function check() {
    if (!sameSession()) {
      stopReading();
      plan();
      return;
    }
    if (retired || signedOut || document.hidden || active.size >= maxReading) return;
    const batch = [...near.entries()]
      .filter(([id, photo]) => !active.has(id) && !photo.done && photo.checks < maxChecks)
      .sort(([, a], [, b]) => a.checks - b.checks || Number(b.foreground) - Number(a.foreground))
      .slice(0, maxReading - active.size);
    // First checks have priority over repeats. For the same number of
    // attempts, prefer the viewport, then rotate within that priority.
    for (const [id, photo] of batch) {
      near.delete(id);
      near.set(id, photo);
    }
    for (const [id, photo] of batch) {
      void read(id, photo).then((receipt) => {
        if (receipt && !retired && !document.hidden) {
          drained.push(receipt);
          frame ??= window.requestAnimationFrame(publish);
        }
        plan();
      });
    }
  }

  // Several detail replies can finish in different turns in one frame. Apply
  // them together instead of relaying a new 2,000-row layout for every reply.
  function publish() {
    frame = undefined;
    const results = drained.splice(0);
    if (retired || signedOut || !sameSession() || document.hidden) return;
    const ready = new Map<string, Outcome>();
    for (const { id, photo, result } of results) if (near.get(id) === photo) ready.set(id, result);
    if (ready.size) onSettled(ready);
  }

  function discardReceipts() {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    drained.length = 0;
  }

  function visibility() {
    if (document.hidden) {
      stopReading();
      discardReceipts();
      // New visible demand gets its own budget, even if the old tab spent it
      // before going away. No paused response can mutate that demand.
      for (const [id, photo] of near) near.set(id, { ...photo, done: false, checks: 0 });
    }
    plan();
  }

  return {
    show(key: string | undefined, assets: ThumbnailTarget[]) {
      if (key !== scope) {
        discardReceipts();
        near.clear();
        stopReading();
        signedOut = false;
        scope = key;
        window.clearInterval(timer);
        timer = undefined;
      }
      const wanted = new Map<string, ThumbnailTarget>();
      if (key !== undefined)
        for (const target of assets) {
          const { asset } = target;
          if (isStillPhoto(asset) && asset.thumbnail === "pending" && (!wanted.has(asset.id) || target.foreground))
            wanted.set(asset.id, target);
        }
      for (const [id, photo] of near) {
        const target = wanted.get(id);
        if (target?.asset.libraryId === photo.libraryId) {
          photo.foreground = target.foreground;
          continue;
        }
        near.delete(id);
        // Keep the slot until fetch actually settles, even when the same
        // item comes back into view before the abort has been observed.
        active.get(id)?.();
      }
      for (const [id, target] of wanted)
        if (!near.has(id))
          near.set(id, { libraryId: target.asset.libraryId, foreground: target.foreground, done: false, checks: 0 });
      if (!near.size) discardReceipts();
      plan();
    },
    visibility,
    stop() {
      retired = true;
      discardReceipts();
      near.clear();
      stopReading();
      plan();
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

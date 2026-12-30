import { useCallback, useRef, useState } from "react";

import { refusalReason } from "../api/unanswered";
import { type Favorite, listFavorites, setFavorite } from "./api";

// What the NAS confirmed last of a track whose write is under way, and what
// the member wants by now.
interface FavoriteIntent {
  confirmed: boolean;
  latest: boolean;
}

const put = (ids: Set<string>, id: string, on: boolean) => (on ? ids.add(id) : ids.delete(id));

// There is at most one request per track, but requests for different tracks
// do not have to wait for each other.
export function useFavoriteIntents(
  writeSignal: () => AbortSignal | undefined,
  writeFailed: (
    error: unknown,
    signal: AbortSignal,
    reread: (signal: AbortSignal) => Promise<unknown>,
  ) => Promise<unknown>,
) {
  // Oldest first: new favorites stay in the order of the member's gestures.
  const [favorites, setFavorites] = useState<ReadonlySet<string>>(() => new Set());
  const displayed = useRef(favorites);
  const intents = useRef(new Map<string, FavoriteIntent>());

  const show = useCallback((next: ReadonlySet<string>) => {
    displayed.current = next;
    setFavorites(next);
  }, []);
  // A track with a write under way keeps what the member chose.
  const loadFavorites = useCallback(
    (items: Favorite[]) => {
      const next = new Set(items.map((item) => item.trackId).reverse());
      for (const id of intents.current.keys()) put(next, id, displayed.current.has(id));
      show(next);
    },
    [show],
  );
  const mark = useCallback(
    (ids: readonly string[], on: boolean) => {
      const next = new Set(displayed.current);
      for (const id of ids) put(next, id, on);
      show(next);
    },
    [show],
  );

  // write resolves with the failure that ended it, if any.
  const write = useCallback(
    async (id: string, intent: FavoriteIntent, signal: AbortSignal): Promise<unknown> => {
      try {
        while (writeSignal() === signal && intent.latest !== intent.confirmed) {
          const target = intent.latest;
          await setFavorite(id, target, signal);
          intent.confirmed = target;
        }
      } catch (caught) {
        mark([id], intent.confirmed);
        return caught;
      } finally {
        intents.current.delete(id);
      }
    },
    [mark, writeSignal],
  );
  const markFavorites = useCallback(
    async (ids: readonly string[], on: boolean) => {
      const signal = writeSignal();
      const changed = [...new Set(ids)].filter((id) => displayed.current.has(id) !== on);
      if (!signal || !changed.length) return;
      mark(changed, on);
      const writes: Promise<unknown>[] = [];
      for (const id of changed) {
        const pending = intents.current.get(id);
        if (pending) pending.latest = on;
        else {
          const intent = { confirmed: !on, latest: on };
          intents.current.set(id, intent);
          writes.push(write(id, intent, signal));
        }
      }
      // One message and one read for all of them; a lost answer goes before a refusal.
      const failures = (await Promise.all(writes)).filter(Boolean);
      if (!failures.length) return;
      const told = failures.find((failure) => !refusalReason(failure, "music")) ?? failures[0];
      await writeFailed(told, signal, async (reading) => loadFavorites(await listFavorites(reading)));
    },
    [loadFavorites, mark, write, writeFailed, writeSignal],
  );
  const toggleFavorite = useCallback(
    (id: string) => void markFavorites([id], !displayed.current.has(id)),
    [markFavorites],
  );
  return { favorites, loadFavorites, markFavorites, toggleFavorite };
}

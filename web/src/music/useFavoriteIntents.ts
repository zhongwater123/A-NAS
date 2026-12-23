import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { APIError } from "../api/client";
import { errorText } from "../api/errorMessages";
import type { Toast } from "../ui/feedback";
import { type Favorite, readFavoriteStatus, setFavorite } from "./api";

interface FavoriteIntent {
  state: "queued" | "pending" | "unknown";
  lastConfirmed: boolean;
  latest: boolean;
}

interface FavoriteOwner {
  // The music window's write signal. It ends when the window closes or the
  // window observes that the session ended.
  signal?: AbortSignal;
  ready: boolean;
  intents: Map<string, FavoriteIntent>;
  pending: Array<[string, FavoriteIntent]>;
  next: number;
  active: number;
  bulkSaving: boolean;
}
const favoriteWriteLimit = 8;

type FavoriteBits = ReadonlyArray<readonly [trackId: string, favorite: boolean]>;
type FavoriteCheck = "reading" | "observed" | "failed";

function refusedBeforeWrite(error: unknown, on: boolean) {
  return (
    error instanceof APIError &&
    ((on && error.status === 404 && error.code === "not_found") ||
      (error.status === 403 && error.code === "not_allowed_for_vnas"))
  );
}

// A member's window owns these intents. There is at most one request per
// track, but requests for different tracks do not have to wait for each other.
export function useFavoriteIntents(
  userId: string,
  client: QueryClient,
  toast: (value: Toast) => void,
  writeSignal: () => AbortSignal | undefined,
) {
  // Oldest first: new favorites stay in the order of the member's gestures.
  const [favorites, setFavorites] = useState<ReadonlySet<string>>(() => new Set());
  const displayed = useRef(favorites);
  const activeOwner = useRef<FavoriteOwner>(undefined);
  const [locked, setLocked] = useState<ReadonlySet<string>>(() => new Set());
  const [check, setCheck] = useState<FavoriteCheck>();
  const [saving, setSaving] = useState(false);

  useLayoutEffect(() => {
    const owner: FavoriteOwner = {
      signal: writeSignal(),
      ready: false,
      intents: new Map(),
      pending: [],
      next: 0,
      active: 0,
      bulkSaving: false,
    };
    activeOwner.current = owner;
    return () => {
      activeOwner.current = undefined;
      owner.intents.clear();
      owner.pending.length = 0;
      void client.cancelQueries({ queryKey: ["music", "favorite-check", userId] });
    };
  }, [client, userId, writeSignal]);

  const owns = useCallback(
    (owner: FavoriteOwner) =>
      activeOwner.current === owner && owner.signal !== undefined && writeSignal() === owner.signal,
    [writeSignal],
  );
  const loadFavorites = useCallback(
    (items: Favorite[]) => {
      const owner = activeOwner.current;
      if (!owner || !owns(owner)) return;
      owner.ready = true;
      displayed.current = new Set(items.map((item) => item.trackId).reverse());
      setFavorites(displayed.current);
    },
    [owns],
  );
  const show = useCallback((values: FavoriteBits) => {
    let next: Set<string> | undefined;
    for (const [id, on] of values) {
      if ((next ?? displayed.current).has(id) === on) continue;
      next ??= new Set(displayed.current);
      if (on) next.add(id);
      else next.delete(id);
    }
    if (next) {
      displayed.current = next;
      setFavorites(next);
    }
  }, []);

  const write = useCallback(
    async (owner: FavoriteOwner, id: string, intent: FavoriteIntent) => {
      const { signal } = owner;
      const current = () => owns(owner) && owner.intents.get(id) === intent;
      while (signal && current()) {
        const target = intent.latest;
        try {
          await setFavorite(id, target, signal);
        } catch (caught) {
          if (!current()) return;
          show([[id, intent.lastConfirmed]]);
          if (refusedBeforeWrite(caught, target)) {
            owner.intents.delete(id);
            if (intent.latest !== intent.lastConfirmed) toast({ tone: "error", text: errorText(caught, "music") });
          } else {
            // The server may have accepted this request before the response
            // was lost. Discard the unsent gesture rather than race that write.
            intent.latest = intent.lastConfirmed;
            intent.state = "unknown";
            setLocked((ids) => new Set(ids).add(id));
            setCheck((previous) => (previous === "reading" ? previous : undefined));
            toast({ tone: "error", text: "收藏修改未确认，未发送后续修改" });
          }
          return;
        }
        if (!current()) return;
        intent.lastConfirmed = target;
        if (intent.latest === target) {
          owner.intents.delete(id);
          return;
        }
      }
    },
    [owns, show, toast],
  );
  // Bound the number of tracks with an admitted write. A slot stays with
  // that track until its existing serial intent settles; a queued gesture
  // that has already returned to its confirmed value needs no request.
  const drain = useCallback(
    (owner: FavoriteOwner) => {
      const admit = () => {
        while (owns(owner) && owner.active < favoriteWriteLimit && owner.next < owner.pending.length) {
          const [id, intent] = owner.pending[owner.next++];
          if (owner.intents.get(id) !== intent || intent.state !== "queued") continue;
          intent.state = "pending";
          owner.active++;
          void write(owner, id, intent).finally(() => {
            owner.active--;
            if (owns(owner)) admit();
          });
        }
        if (owner.next === owner.pending.length) {
          owner.pending = [];
          owner.next = 0;
        }
        if (owner.bulkSaving && owner.active === 0 && owns(owner)) {
          owner.bulkSaving = false;
          setSaving(false);
        }
      };
      admit();
    },
    [owns, write],
  );

  const markFavorites = useCallback(
    (ids: readonly string[], on: boolean) => {
      const owner = activeOwner.current;
      if (!owner?.ready || !owns(owner)) return;
      const changed: Array<[string, boolean]> = [];
      for (const id of new Set(ids)) {
        const existing = owner.intents.get(id);
        const before = displayed.current.has(id);
        if (existing?.state === "unknown" || before === on) continue;
        changed.push([id, on]);
        if (existing) {
          existing.latest = on;
          // Nothing has been sent for a queued intent. Drop it instead of
          // sending a compensating write, and skip its stale FIFO token.
          if (existing.state === "queued" && on === existing.lastConfirmed) owner.intents.delete(id);
        } else {
          const intent: FavoriteIntent = { state: "queued", lastConfirmed: before, latest: on };
          owner.intents.set(id, intent);
          owner.pending.push([id, intent]);
        }
      }
      show(changed);
      // A series of reversals can leave many never-admitted tokens behind a
      // held request. Compact on gestures only, amortizing the scan instead
      // of shifting or rescanning the queue on each response.
      if (owner.pending.length > 2 * owner.intents.size + 64) {
        owner.pending = owner.pending.slice(owner.next).filter(([id, intent]) => owner.intents.get(id) === intent);
        owner.next = 0;
      }
      if (!owner.bulkSaving && owner.active + owner.pending.length - owner.next > favoriteWriteLimit) {
        owner.bulkSaving = true;
        setSaving(true);
      }
      drain(owner);
    },
    [owns, show, drain],
  );
  const toggleFavorite = useCallback((id: string) => markFavorites([id], !displayed.current.has(id)), [markFavorites]);

  const checkFavorites = async () => {
    const owner = activeOwner.current;
    if (!owner || !owns(owner)) return;
    const key = ["music", "favorite-check", userId] as const;
    if (client.isFetching({ queryKey: key, exact: true })) return;
    const toCheck = [...owner.intents].filter(([, intent]) => intent.state === "unknown");
    if (!toCheck.length) return;
    setCheck("reading");
    try {
      const rows = await client.fetchQuery({
        queryKey: key,
        queryFn: ({ signal }) => readFavoriteStatus(signal),
        staleTime: 0,
      });
      if (!owns(owner)) return;
      const present = new Set(rows.map((row) => row.trackId));
      if (present.size !== rows.length) {
        setCheck("failed");
        return;
      }
      show(toCheck.filter(([id, intent]) => owner.intents.get(id) === intent).map(([id]) => [id, present.has(id)]));
      // A GET reports a membership bit, not the completion of a write.
      // It cannot release the affected track's fence in this window.
      // Unknown intents stay fenced until this owner retires, so a larger
      // count means another write became unknown after this read began.
      let unknown = 0;
      for (const intent of owner.intents.values()) if (intent.state === "unknown") unknown++;
      setCheck(unknown === toCheck.length ? "observed" : undefined);
    } catch {
      if (owns(owner)) setCheck("failed");
    }
  };
  return { favorites, loadFavorites, markFavorites, toggleFavorite, locked, check, checkFavorites, saving };
}

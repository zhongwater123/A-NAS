import { type SetStateAction, useCallback, useLayoutEffect, useRef, useState } from "react";

export const desktopOrderStorageKey = "a-nas.desktop-order.v1";

interface OrderState {
  canonical: string[];
  order: string[];
  ids: string[];
  signature: string;
}

// Remember opaque IDs without admitting them to the visible desktop. A list
// of installed shortcuts can arrive after built-in icons, or omit an app on
// a later read. Only the current app list establishes what can be shown.
function rememberOrder(stored: readonly string[], ids: readonly string[]): string[] {
  return [...new Set([...stored, ...ids])];
}

function stateFor(canonical: string[], ids: string[], signature: string): OrderState {
  const remembered = rememberOrder(canonical, ids);
  return { canonical: remembered, order: mergeOrder(remembered, ids), ids, signature };
}

// A gesture rearranges the visible slots only, leaving temporarily absent
// IDs in their remembered slots.
export function reorderVisible(canonical: readonly string[], current: readonly string[], next: readonly string[]) {
  const reordered = mergeOrder(next, current);
  const visible = new Set(current);
  let at = 0;
  return canonical.map((id) => (visible.has(id) ? reordered[at++] : id));
}

// Keeps one browser-wide order; unknown IDs never render or participate in
// gestures. A new ID appends, and a returning stable ID keeps its position.
export function useDesktopOrder(defaultIDs: string[]) {
  const signature = defaultIDs.join("\n");
  const [state, setState] = useState(() => stateFor(readStoredOrder() ?? [], defaultIDs, signature));
  if (state.signature !== signature) setState(stateFor(state.canonical, defaultIDs, signature));
  const committed = useRef(state);
  useLayoutEffect(() => {
    committed.current = state;
  }, [state]);

  const setOrder = useCallback((update: SetStateAction<string[]>) => {
    setState((current) => {
      const next = typeof update === "function" ? update(current.order) : update;
      return stateFor(reorderVisible(current.canonical, current.order, next), current.ids, current.signature);
    });
  }, []);

  const restoreOrder = useCallback((snapshot: string[]) => {
    setState((current) => stateFor(rememberOrder(snapshot, current.canonical), current.ids, current.signature));
  }, []);

  const save = useCallback((next: string[]) => {
    const { canonical, order } = committed.current;
    try {
      localStorage.setItem(desktopOrderStorageKey, JSON.stringify(reorderVisible(canonical, order, next)));
    } catch {
      // Storage can be unavailable (private mode, quota); the order still applies for this session.
    }
  }, []);

  return { order: state.order, canonical: state.canonical, setOrder, restoreOrder, save };
}

export function mergeOrder(stored: readonly string[] | undefined, ids: readonly string[]): string[] {
  const known = new Set(ids);
  const kept = (stored ?? []).filter((id, index, all) => known.has(id) && all.indexOf(id) === index);
  const keptSet = new Set(kept);
  return [...kept, ...ids.filter((id) => !keptSet.has(id))];
}

export function moveItem(order: readonly string[], id: string, toIndex: number): string[] {
  const from = order.indexOf(id);
  const target = Math.max(0, Math.min(order.length - 1, toIndex));
  if (from < 0 || from === target) return [...order];
  const next = order.filter((item) => item !== id);
  next.splice(target, 0, id);
  return next;
}

function readStoredOrder(): string[] | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(desktopOrderStorageKey) ?? "null");
    return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
  } catch {
    return undefined;
  }
}

import { useMemo, useState } from "react";

import { compareNames } from "../lib/fileNames";

export type FileSort = "name" | "modifiedAt" | "type" | "sizeBytes" | "manual";
export type FileOrder = {
  sortBy: FileSort;
  direction: "ascending" | "descending";
  pinned: ReadonlySet<string>;
  manual: string[];
};
export type OrderableFile = {
  id: string;
  name: string;
  kind: "directory" | "resource" | "file";
  modifiedAt: string;
  type: string;
  sizeBytes: number;
};
const defaults: FileOrder = { sortBy: "name", direction: "ascending", pinned: new Set(), manual: [] };

export function fileOrderKey(userID: string, spaceID: string, parentID: string) {
  return `a-nas.file-order.v1:${JSON.stringify([userID, spaceID, parentID])}`;
}

function readStoredOrder(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function parseOrder(raw: string | null): FileOrder {
  if (raw === null) return defaults;
  try {
    const value = JSON.parse(raw);
    if (
      !value ||
      !["name", "modifiedAt", "type", "sizeBytes", "manual"].includes(value.sortBy) ||
      !["ascending", "descending"].includes(value.direction) ||
      ![value.pinned, value.manual].every((ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string"))
    )
      return defaults;
    return {
      sortBy: value.sortBy,
      direction: value.direction,
      pinned: new Set<string>(value.pinned),
      manual: [...new Set<string>(value.manual)],
    };
  } catch {
    return defaults;
  }
}

// Store only opaque IDs, scoped to the signed-in user and the directory. A
// failed read/listing never prunes preferences, so offline data keeps its order.
export function useFileOrder(userID: string, spaceID: string, parentID: string) {
  const key = fileOrderKey(userID, spaceID, parentID);
  const [cache, setCache] = useState<Record<string, FileOrder>>({});
  const [storageError, setStorageError] = useState("");
  const saved = cache[key];
  // Keep reading the current stored preference on render, but don't rebuild
  // a validated order object for the very same stored value.
  const stored = saved ? null : readStoredOrder(key);
  const order = useMemo(() => saved ?? parseOrder(stored), [saved, stored]);
  const save = (next: FileOrder) => {
    setCache((current) => ({ ...current, [key]: next }));
    try {
      localStorage.setItem(key, JSON.stringify({ ...next, pinned: [...next.pinned] }));
      setStorageError("");
    } catch {
      setStorageError("浏览器无法保存排序偏好；本次打开期间仍然有效。");
    }
  };
  return { order, save, storageError, scope: key };
}

export function isPinned(item: OrderableFile, order: FileOrder) {
  return item.kind === "directory" && order.pinned.has(item.id);
}

export function sortFiles<T extends OrderableFile>(items: T[], order: FileOrder): T[] {
  if (items.length < 2) return [...items];
  const ranks = order.sortBy === "manual" ? new Map(order.manual.map((id, index) => [id, index])) : undefined;
  const modifiedTimes = order.sortBy === "modifiedAt" ? new Map<string, number>() : undefined;
  const subMilliseconds = order.sortBy === "modifiedAt" ? new Map<string, number>() : undefined;
  const modifiedTime = (value: string) => {
    const cached = modifiedTimes?.get(value);
    if (cached !== undefined) return cached;
    const timestamp = Date.parse(value);
    modifiedTimes?.set(value, timestamp);
    return timestamp;
  };
  // Date.parse truncates RFC3339 fractional seconds to milliseconds. Only
  // derive the remaining nanoseconds when two timestamps share a millisecond.
  const subMillisecond = (value: string) => {
    const cached = subMilliseconds?.get(value);
    if (cached !== undefined) return cached;
    const fraction = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.(\d{4,9})(?:Z|[+-]\d{2}:\d{2})$/.exec(value)?.[1];
    const remainder = fraction && Number.isFinite(modifiedTime(value)) ? Number(fraction.padEnd(9, "0").slice(3)) : 0;
    subMilliseconds?.set(value, remainder);
    return remainder;
  };
  const nameCompare = (a: T, b: T) => compareNames(a.name, b.name) || a.id.localeCompare(b.id);
  return [...items].sort((a, b) => {
    const pin = order.pinned.size ? Number(isPinned(b, order)) - Number(isPinned(a, order)) : 0;
    if (pin) return pin;
    if (ranks) {
      return (
        (ranks.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (ranks.get(b.id) ?? Number.MAX_SAFE_INTEGER) || nameCompare(a, b)
      );
    }
    const groups = { directory: 0, resource: 1, file: 2 };
    const group = groups[a.kind] - groups[b.kind];
    if (group) return group;
    let result = 0;
    if (order.sortBy === "modifiedAt") {
      result = (modifiedTime(a.modifiedAt) || 0) - (modifiedTime(b.modifiedAt) || 0);
      if (!result && a.modifiedAt !== b.modifiedAt)
        result = subMillisecond(a.modifiedAt) - subMillisecond(b.modifiedAt);
    }
    if (order.sortBy === "sizeBytes") result = a.sizeBytes - b.sizeBytes;
    if (order.sortBy === "type") result = compareNames(a.type, b.type);
    return (result || nameCompare(a, b)) * (order.direction === "ascending" ? 1 : -1);
  });
}

export function reorderFiles(items: OrderableFile[], order: FileOrder, sourceID: string, targetID: string): FileOrder {
  const sorted = sortFiles(items, order);
  const from = sorted.findIndex((item) => item.id === sourceID);
  const to = sorted.findIndex((item) => item.id === targetID);
  if (
    order.sortBy !== "manual" ||
    from < 0 ||
    to < 0 ||
    from === to ||
    isPinned(sorted[from], order) !== isPinned(sorted[to], order)
  )
    return order;
  const [source] = sorted.splice(from, 1);
  sorted.splice(to, 0, source);
  return { ...order, manual: sorted.map((item) => item.id) };
}

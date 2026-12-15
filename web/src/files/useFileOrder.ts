import { useMemo, useState } from "react";

import { compareNames } from "../lib/fileNames";

export type FileSort = "name" | "modifiedAt" | "type" | "sizeBytes" | "manual";
export type FileOrder = {
  sortBy: FileSort;
  direction: "ascending" | "descending";
  pinned: string[];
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
const defaults: FileOrder = { sortBy: "name", direction: "ascending", pinned: [], manual: [] };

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
      pinned: [...new Set<string>(value.pinned)],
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
      localStorage.setItem(key, JSON.stringify(next));
      setStorageError("");
    } catch {
      setStorageError("浏览器无法保存排序偏好；本次打开期间仍然有效。");
    }
  };
  return { order, save, storageError, scope: key };
}

export function isPinned(item: OrderableFile, order: FileOrder) {
  return item.kind === "directory" && order.pinned.includes(item.id);
}

export function sortFiles<T extends OrderableFile>(items: T[], order: FileOrder): T[] {
  if (items.length < 2) return [...items];
  const ranks = order.sortBy === "manual" ? new Map(order.manual.map((id, index) => [id, index])) : undefined;
  // Only directories use pins. Avoid indexing stale pins for file-heavy
  // listings; stop counting once there are enough directories to index.
  const linearPinLimit = 16;
  const linearDirectoryLimit = 64;
  let directories = 0;
  const indexPins =
    order.pinned.length > linearPinLimit &&
    items.length > linearDirectoryLimit &&
    items.some((item) => item.kind === "directory" && ++directories > linearDirectoryLimit);
  const pins = indexPins ? new Set<string>() : undefined;
  if (pins) {
    // Persisted pins can outlive thousands of deleted or moved directories.
    // Index only the IDs in this sort, and stop if they are all matched.
    const remaining = new Set<string>();
    for (const item of items) if (item.kind === "directory") remaining.add(item.id);
    for (const id of order.pinned) {
      if (remaining.delete(id)) pins.add(id);
      if (remaining.size === 0) break;
    }
  }
  const pinned = (item: T) => item.kind === "directory" && (pins ? pins.has(item.id) : order.pinned.includes(item.id));
  const nameCompare = (a: T, b: T) => compareNames(a.name, b.name) || a.id.localeCompare(b.id);
  return [...items].sort((a, b) => {
    const pin = order.pinned.length ? Number(pinned(b)) - Number(pinned(a)) : 0;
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
    if (order.sortBy === "modifiedAt") result = (Date.parse(a.modifiedAt) || 0) - (Date.parse(b.modifiedAt) || 0);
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

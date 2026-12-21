import { type RefObject, useLayoutEffect, useRef } from "react";

import { watchSession } from "../api/client";
import type { RestoredEntry } from "../api.generated";
import { listVersions } from "../backup/api";
import { listEntries } from "../files/api";
import type { TransferLocation } from "../transfers/api";
import { appWindowShown } from "../ui/useWindowShown";

interface LocationRead {
  signal: AbortSignal;
  current: () => boolean;
}

// Each Show click owns its reads. A later location action or window/account
// close/hide retires them; the session check also covers a change before unmount.
export function useLocationReads(root: RefObject<HTMLElement | null>, shown: boolean, spaceScope: string) {
  const pending = useRef<AbortController>(undefined);
  useLayoutEffect(() => () => pending.current?.abort(), [shown, spaceScope]);
  const sameSession = watchSession();
  const current = () => Boolean(root.current?.isConnected) && sameSession();
  const visible = () => current() && root.current !== null && appWindowShown(root.current);
  return {
    current,
    sameSession,
    begin(): LocationRead | undefined {
      if (!visible()) return;
      pending.current?.abort();
      const read = new AbortController();
      pending.current = read;
      return { signal: read.signal, current: () => !read.signal.aborted && visible() };
    },
  };
}

// The old names are a cheap hint, not an identity. Only resolve a complete
// trail whose last ID matches the receipt, in the same space and hierarchy.
export async function restoredFolders(
  restored: RestoredEntry,
  parentId: string,
  originalPath: string,
  read: LocationRead,
): Promise<TransferLocation["folders"] | undefined> {
  const resolve = async (names: string[]) => {
    if (!names.length || names.some((name) => !name)) return;
    const trail: TransferLocation["folders"] = [];
    let listingParent = "";
    for (const name of names) {
      if (!read.current()) return;
      const entries = await listEntries(restored.spaceId, listingParent, read.signal);
      if (!read.current()) return;
      const folder = entries.find(
        (entry) =>
          entry.spaceId === restored.spaceId &&
          entry.kind === "directory" &&
          entry.name === name &&
          (entry.parentId ?? "") === listingParent,
      );
      if (!folder?.id) return;
      trail.push({ id: folder.id, name: folder.name });
      listingParent = folder.id;
    }
    return listingParent === parentId ? trail : undefined;
  };

  let trail = await resolve(originalPath ? originalPath.split("/") : []);
  if (!trail && read.current()) {
    // The Versions read reports the live ID's catalog path, even without a
    // backup version. It has no space/parent identity, so use only the names.
    const live = await listVersions(restored.id, read.signal);
    const names = live.path.split("/");
    const name = names.pop();
    if (
      live.inSpace !== true ||
      live.kind !== restored.kind ||
      !name ||
      name !== live.name ||
      names.join("/") === originalPath
    )
      return;
    trail = await resolve(names);
  }
  if (!trail || !read.current()) return;
  const entries = await listEntries(restored.spaceId, parentId, read.signal);
  if (
    read.current() &&
    entries.some(
      (entry) =>
        entry.id === restored.id &&
        entry.spaceId === restored.spaceId &&
        entry.parentId === parentId &&
        entry.kind === restored.kind,
    )
  )
    return trail;
}

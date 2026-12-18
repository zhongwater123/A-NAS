// The files read in this tab (model/localImport.ts, 桌面级), as the pages
// look them up, and what the pages need of them: the key a project's file is
// found by, the list emptied while a project was made, and the types.
import { useCallback, useMemo } from "react";

import type { Project } from "../api/client";
import { type LocalEntry, projectFileKey } from "../model/localImport";

export {
  type Added,
  ListEmptied,
  type LocalEntry,
  type LocalImport,
  projectFileKey,
  type ReadState,
} from "../model/localImport";

/**
 * The local entry of a project's file, for its frame and its state here:
 * the project's entries by key, made once as they change, not searched for
 * each file a page draws.
 */
export function useEntryOf(entries: readonly LocalEntry[], projectId: string) {
  const byKey = useMemo(
    () => new Map(entries.filter((entry) => entry.projectId === projectId).map((entry) => [entry.key, entry])),
    [entries, projectId],
  );
  return useCallback((file: Project["files"][number]) => byKey.get(projectFileKey(file)), [byKey]);
}

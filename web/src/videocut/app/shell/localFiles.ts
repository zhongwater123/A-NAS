// The files read in this tab (model/localImport.ts, 桌面级), as the pages
// look them up, and what the pages need of them: the key a project's file is
// found by, the list emptied while a project was made, and the types.
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import type { Project } from "../../api/client";
import { type LocalEntry, type LocalImport, localImport, projectFileKey } from "../../model/localImport";
import { keys } from "../../model/works";
import { useNav } from "./nav";
import { useSetWork } from "./works";

export {
  type Added,
  ListEmptied,
  type LocalEntry,
  type LocalImport,
  projectFileKey,
  type ReadState,
} from "../../model/localImport";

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

/** The files of the start page's list and of projects, as they are read in this tab (localImport.ts). */
export function useLocalFiles(store: LocalImport = localImport) {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/**
 * What the server answers this tab's reading of files goes to this
 * window's cache while it is open. The window mounts it once.
 */
export function useLocalAnswers(store: LocalImport = localImport) {
  const setWork = useSetWork();
  useEffect(() => store.onProject(setWork), [store, setWork]);
}

/**
 * What 跳过 answered goes to the window's cache. Skipping the last file
 * deleted the project: if it is still open, the window returns to Start.
 */
export function useAfterSkip() {
  const setWork = useSetWork();
  const client = useQueryClient();
  const { backFromWork } = useNav();
  return useCallback(
    (workId: string, work: Project | undefined) => {
      if (work) return void setWork(work);
      backFromWork(workId);
      void client.invalidateQueries({ queryKey: keys.works });
    },
    [setWork, client, backFromWork],
  );
}

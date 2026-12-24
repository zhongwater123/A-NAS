// The files read in this tab (model/localImport.ts, 桌面级), as the pages
// look them up, and what the pages need of them: the key a project's file is
// found by, a pick sorted before a project takes it (model/importBatch.ts),
// a project made of it, and the types.
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import type { Project } from "../../api/client";
import { type Rejection, setImportIssues } from "../../model/importBatch";
import { type LocalEntry, type LocalImport, localImport, projectFileKey } from "../../model/localImport";
import { keys } from "../../model/works";
import { failureOf, useAnnounce } from "./announce";
import { useNav } from "./nav";
import { useSetWork } from "./works";

export { batchProgress, importingFiles, inspectBatch, type Rejection } from "../../model/importBatch";
export {
  type Added,
  keyOf,
  type LocalEntry,
  type LocalImport,
  MAX_FILES,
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
 * A project made of the files picked (导入视频, 试用示例), opened at once: its
 * files are read while its page shows. issues are the files refused, kept
 * with it. Nothing while another is being made, nor from a list let go since.
 */
export function useBeginWork() {
  const nav = useNav();
  const client = useQueryClient();
  const { panelVersion } = useLocalFiles();
  const setWork = useSetWork();
  const announce = useAnnounce();
  return async (files: File[], folderName?: string, issues: Rejection[] = []) => {
    const state = localImport.getSnapshot();
    if (state.creating || state.panelVersion !== panelVersion) return;
    if (state.panel) localImport.leavePanel(state.panel);
    try {
      const work = await localImport.beginWork(files, folderName);
      if (!work) return;
      setWork(work);
      if (localImport.getSnapshot().panel !== work.id) return;
      localImport.leavePanel(work.id);
      setImportIssues(client, work.id, () => issues);
      void client.invalidateQueries({ queryKey: keys.works });
      nav.openWork(work.id);
    } catch (error) {
      announce({ kind: "createFailed", failure: failureOf(error) });
    }
  };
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

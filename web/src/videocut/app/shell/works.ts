// Projects through TanStack Query (#271): the list and one project, read
// every few seconds while the window shows (shown.ts) and stopped while it
// is minimized (the reads are model/works.ts's). A project's state decides
// its page (lib/pages.ts).
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext } from "react";

import type { Project, SelectionChange } from "../../api/client";
import { localImport } from "../../model/localImport";
import { venusUpload } from "../../model/venusUpload";
import { isGone, keys, putWork, removeWork, renameWork, workQuery, worksQuery } from "../../model/works";
import { useShown } from "./shown";

// Poll is how often projects are read again: 5 seconds, less in tests.
export const Poll = createContext(5_000);

export type { SelectionChange };

/** How often what the page shows is read again: every Poll, and not while the window is minimized. */
export function useInterval(): number | false {
  const shown = useShown();
  const poll = useContext(Poll);
  return shown ? poll : false;
}

/** The project is read again when its page opens, whatever was read of it before. */
export const staleWork = (client: QueryClient, workId: string) =>
  void client.invalidateQueries({ queryKey: keys.work(workId), exact: true, refetchType: "none" });

/** The member's projects, newest first, and last the sample every member has (M1-1). */
export function useWorks() {
  return useQuery({ ...worksQuery(), refetchInterval: useInterval() });
}

// Whether a read failed for the project being gone; the View asks it.
export { isGone };

/** One project: its state, progress and settings, read again while its work goes on, and no more once it is gone. */
export function useWork(workId: string, enabled = true) {
  const interval = useInterval();
  const client = useQueryClient();
  return useQuery({
    ...workQuery(client, workId),
    enabled,
    refetchInterval: (query) => (isGone(query.state.error) ? false : interval),
  });
}

/** Giving a project another name; the list reads again after. */
export function useRename(workId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => renameWork(workId, name),
    onSuccess: (work) => {
      putWork(client, work);
      return client.invalidateQueries({ queryKey: keys.works });
    },
  });
}

/** Deleting a project (M1-2); the list reads again after. */
export function useRemoveWork() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: removeWork,
    onSuccess: (_, workId) => {
      // Its files read in the browser go with it (资源分级), and so do the
      // uploads of its videos still on their way: its work stops.
      localImport.dropProject(workId);
      venusUpload.stop(workId);
      client.removeQueries({ queryKey: keys.work(workId) });
      return client.invalidateQueries({ queryKey: keys.works });
    },
  });
}

// setWork puts a project an operation answered with into the cache, so the
// shell moves to its page without waiting for the next read. It stays the
// same function while the page does.
export function useSetWork() {
  const client = useQueryClient();
  return useCallback((work: Project) => putWork(client, work), [client]);
}

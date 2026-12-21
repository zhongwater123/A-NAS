// Projects through TanStack Query (#271): the list and one project, read
// every few seconds while the window shows (shown.ts) and stopped while it
// is minimized. A project's state decides its page (lib/pages.ts).
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext } from "react";

import { APIError } from "../../api/client";
import { errorCodeText } from "../../api/errorMessages";
import {
  deleteProject,
  getProject,
  isGone,
  listProjects,
  type Project,
  type SelectionChange,
  updateSettings,
} from "../api/client";
import { localImport } from "./localImport";
import { useShown } from "./shown";
import { venusUpload } from "./venusUpload";

// Poll is how often projects are read again: 5 seconds, less in tests.
export const Poll = createContext(5_000);

export const keys = {
  all: ["videocut"] as const,
  works: ["videocut", "works"] as const,
  work: (id: string) => ["videocut", "work", id] as const,
  timeline: (id: string) => ["videocut", "work", id, "timeline"] as const,
  song: (id: string) => ["videocut", "work", id, "song"] as const,
  allCandidates: (id: string) => ["videocut", "work", id, "candidates"] as const,
  candidates: (id: string, slot: number) => ["videocut", "work", id, "candidates", slot] as const,
  imported: (id: string) => ["videocut", "work", id, "imported"] as const,
  catalog: ["videocut", "catalog"] as const,
};

export type { SelectionChange };

// The 勾选 and 星标 changes of a project not answered yet (useSelection).
export const selectionKey = (workId: string) => ["videocut", "selection", workId] as const;

// selected is a project with 勾选 and 星标 changed as the server will
// change them: in order, so a later change of a file wins, and keeping a
// star within 勾选 as the server does (starring selects, leaving a file out
// unstars it).
export function selected(work: Project, changes: readonly SelectionChange[]): Project {
  if (changes.length === 0) return work;
  const files = new Map(work.files.map((file) => [file.id, file]));
  for (const { fileId, selected: chosen, starred } of changes) {
    const file = files.get(fileId);
    if (!file) continue;
    const next = { ...file };
    if (chosen !== undefined) next.selected = chosen;
    if (starred !== undefined) next.starred = starred;
    if (starred) next.selected = true;
    if (chosen === false) next.starred = false;
    files.set(fileId, next);
  }
  return { ...work, files: work.files.map((file) => files.get(file.id) ?? file) };
}

// withPending is a project the server answered with, as the page shows it:
// with the 勾选 and 星标 not answered yet, so a read or the answer to
// something else does not put back what was there before a click.
function withPending(client: QueryClient, work: Project): Project {
  const pending = client.getMutationCache().findAll({ mutationKey: selectionKey(work.id), status: "pending" });
  return selected(
    work,
    pending.flatMap((mutation) => (mutation.state.variables as SelectionChange[] | undefined) ?? []),
  );
}

/** How often what the page shows is read again: every Poll, and not while the window is minimized. */
export function useInterval(): number | false {
  const shown = useShown();
  const poll = useContext(Poll);
  return shown ? poll : false;
}

/** The member's projects, newest first, and last the sample every member has (M1-1). */
export function useWorks() {
  return useQuery({
    queryKey: keys.works,
    queryFn: ({ signal }) => listProjects(signal),
    refetchInterval: useInterval(),
  });
}

export { isGone };

// limitText says a limit the server refused a request by (422), as
// too_many_projects, in the words of api/errorMessages.ts; undefined for a
// failure that retrying may get past.
export const limitText = (error: unknown) =>
  error instanceof APIError && error.status === 422 ? errorCodeText(error.code, "videocut") : undefined;

/** One project: its state, progress and settings, read again while its work goes on, and no more once it is gone. */
export function useWork(workId: string, enabled = true) {
  const interval = useInterval();
  const client = useQueryClient();
  return useQuery({
    queryKey: keys.work(workId),
    enabled,
    queryFn: ({ signal }) => getProject(workId, signal).then((work) => withPending(client, work)),
    refetchInterval: (query) => (isGone(query.state.error) ? false : interval),
  });
}

export function useRename(id: string) {
  const client = useQueryClient();
  const set = useSetWork();
  return useMutation({
    mutationFn: (name: string) => {
      const change = { name, aspect: undefined };
      return updateSettings(id, change);
    },
    onSuccess: (project) => {
      set(project);
      return client.invalidateQueries({ queryKey: keys.works });
    },
  });
}

/** Deleting a project (M1-2); the list reads again after. */
export function useRemoveWork() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (workId: string) => deleteProject(workId),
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
  return useCallback((work: Project) => client.setQueryData(keys.work(work.id), withPending(client, work)), [client]);
}

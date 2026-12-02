// Projects through TanStack Query (#271): the list and one project, read
// every few seconds while the window shows (shown.ts) and stopped while it
// is minimized. A project's state decides its page (lib/pages.ts).
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext } from "react";

import { APIError } from "../../api/client";
import { deleteProject, getProject, listProjects, type Project } from "../api/client";
import { localImport } from "./localImport";
import { useShown } from "./shown";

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

function useInterval(): number | false {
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

// isGone is whether a read says the project is gone: only the server's
// not_found does; a failed read may succeed the next time.
export const isGone = (error: unknown) => error instanceof APIError && error.code === "not_found";

// isFull is whether making a project failed because the member keeps as
// many as they may: they delete some first.
export const isFull = (error: unknown) => error instanceof APIError && error.code === "too_many_projects";

/** One project: its state, progress and settings, read again while its work goes on, and no more once it is gone. */
export function useWork(workId: string) {
  const interval = useInterval();
  return useQuery({
    queryKey: keys.work(workId),
    queryFn: ({ signal }) => getProject(workId, signal),
    refetchInterval: (query) => (isGone(query.state.error) ? false : interval),
  });
}

/** Deleting a project (M1-2); the list reads again after. */
export function useRemoveWork() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (workId: string) => deleteProject(workId),
    onSuccess: (_, workId) => {
      // Its files read in the browser go with it (资源分级).
      localImport.dropProject(workId);
      return client.invalidateQueries({ queryKey: keys.works });
    },
  });
}

// setWork puts a project an operation answered with into the cache, so the
// shell moves to its page without waiting for the next read. It stays the
// same function while the page does.
export function useSetWork() {
  const client = useQueryClient();
  return useCallback((work: Project) => client.setQueryData(keys.work(work.id), work), [client]);
}

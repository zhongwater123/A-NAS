// Projects in the window's TanStack Query cache (#271): the keys every read
// and write of a project's data is kept under, the reads of the list and of
// one project, and what an operation answered put in the cache. app/ reads
// and writes the cache through these; the View never does.
import { type QueryClient, queryOptions } from "@tanstack/react-query";

import {
  deleteProject,
  getProject,
  isGone,
  listProjects,
  type Project,
  type SelectionChange,
  updateSettings,
} from "../api/client";

export type { SelectionChange };
export { isGone };

export const keys = {
  all: ["videocut"] as const,
  works: ["videocut", "works"] as const,
  work: (id: string) => ["videocut", "work", id] as const,
  timeline: (id: string) => ["videocut", "work", id, "timeline"] as const,
  song: (id: string) => ["videocut", "work", id, "song"] as const,
  allCandidates: (id: string) => ["videocut", "work", id, "candidates"] as const,
  candidates: (id: string, slot: number) => ["videocut", "work", id, "candidates", slot] as const,
  // An opening's, not the work's: 刷新 leaves them as they show.
  tags: (id: string, opening: string) => ["videocut", "tags", id, opening] as const,
  imported: (id: string) => ["videocut", "work", id, "imported"] as const,
  catalog: ["videocut", "catalog"] as const,
};

// The 勾选 and 星标 changes of a project not answered yet (useSelection).
export const selectionKey = (workId: string) => ["videocut", "selection", workId] as const;

// selected is a project with 勾选 and 星标 changed as the server will
// change them: in order, so a later change of a file wins. Stars and
// checkmarks are independent: a single click can explicitly change both,
// whereas brush and bulk operations change only checkmarks.
export function selected(work: Project, changes: readonly SelectionChange[]): Project {
  if (changes.length === 0) return work;
  const files = new Map(work.files.map((file) => [file.id, file]));
  for (const { fileId, selected: chosen, starred } of changes) {
    const file = files.get(fileId);
    if (!file) continue;
    const next = { ...file };
    if (chosen !== undefined) next.selected = chosen;
    if (starred !== undefined) next.starred = starred;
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

/**
 * putWork puts a project an operation answered with into the cache, so the
 * shell moves to its page without waiting for the next read.
 */
export const putWork = (client: QueryClient, work: Project) =>
  client.setQueryData(keys.work(work.id), withPending(client, work));

/** The member's projects, newest first, and last the sample every member has (M1-1). */
export const worksQuery = () => queryOptions({ queryKey: keys.works, queryFn: ({ signal }) => listProjects(signal) });

/** One project, with the 勾选 and 星标 not answered yet. */
export const workQuery = (client: QueryClient, workId: string) =>
  queryOptions({
    queryKey: keys.work(workId),
    queryFn: ({ signal }) => getProject(workId, signal).then((work) => withPending(client, work)),
  });

/** Gives a project another name. */
export const renameWork = (workId: string, name: string) => updateSettings(workId, { name });

/** Deletes a project (M1-2). */
export const removeWork = (workId: string) => deleteProject(workId);

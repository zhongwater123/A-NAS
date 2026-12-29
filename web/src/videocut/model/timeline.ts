// The film as it is (the timeline) and what each slot may take (its
// candidates), in the window's cache, and the one way the film changes: an
// edit, an undo or a redo on the revision it was read at
// (docs/specs/venus.md#镜头操作). No lock, history or announcement here:
// those are app/cut/editor.ts's.
import { type QueryClient, queryOptions } from "@tanstack/react-query";

import { APIError } from "../../api/client";
import {
  type Edit,
  editTimeline,
  getTimeline,
  listCandidates,
  listImported,
  listTags,
  redoTimeline,
  type Shot,
  type Tags,
  type Timeline,
  undoTimeline,
} from "../api/client";
import { ASSISTANT_TIMEOUT } from "./assistant";
import { keys } from "./works";

/** A read given up after ASSISTANT_TIMEOUT, or when signal says so. */
export const timed = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(ASSISTANT_TIMEOUT)]);

/** The film as it is, once made. */
export const timelineQuery = (workId: string) =>
  queryOptions({ queryKey: keys.timeline(workId), queryFn: ({ signal }) => getTimeline(workId, signal) });

/** A slot's candidates, at most six (M7-1); distinctAssets asks for one of each video, and tag for all of a tag's. */
export const candidatesQuery = (workId: string, slot: number, distinctAssets = false, tag?: string) =>
  queryOptions({
    queryKey: [...keys.candidates(workId, slot), distinctAssets, tag] as const,
    queryFn: ({ signal }) => listCandidates(workId, slot, timed(signal), distinctAssets, tag),
    // Kept while the window is open: a slot turned back to shows them at
    // once, however long ago. Any edit empties them (freshCandidates).
    gcTime: Infinity,
  });

// TAGS_AGAIN is how often the tags are asked for while they are being made.
const TAGS_AGAIN = 2_000;

/**
 * The tags above the candidates, as they were when this opening of the page
 * read them (docs/specs/venus-candidate-tags.md): none comes, goes or moves
 * with an edit. Only those still being made then come once they are, after
 * those shown.
 */
export const tagsQuery = (client: QueryClient, workId: string, opening: string) =>
  queryOptions({
    queryKey: keys.tags(workId, opening),
    queryFn: async ({ signal }): Promise<Tags> => {
      const { pending, items } = await listTags(workId, timed(signal));
      const shown = client.getQueryData<Tags>(keys.tags(workId, opening))?.items ?? [];
      return { pending, items: [...shown, ...items.filter((tag) => !shown.some(({ name }) => name === tag.name))] };
    },
    staleTime: Infinity,
    gcTime: Infinity,
    refetchInterval: ({ state }) => (state.data?.pending ? TAGS_AGAIN : false),
  });

/**
 * 添加素材 · 已导入素材 (M7-4): the project's uploaded and analysed videos,
 * each with whether its preview proxy is made.
 */
export const importedQuery = (workId: string) =>
  queryOptions({ queryKey: keys.imported(workId), queryFn: ({ signal }) => listImported(workId, timed(signal)) });

/** The revision of the timeline in the cache; undefined while none is read. */
export const timelineRevision = (client: QueryClient, workId: string): number | undefined =>
  client.getQueryData<Timeline>(keys.timeline(workId))?.revision;

/** A slot's shot as the cache has it now (read when called, not when drawn); undefined without one. */
export const shotNow = (client: QueryClient, workId: string, slot: number): Shot | undefined =>
  client.getQueryData<Timeline>(keys.timeline(workId))?.shots.find((shot) => shot.slot === slot);

// What a slot may take changes with the film: a beat taken out is a
// candidate again, and the one put in is not. The lists are emptied at once
// and read again in the background, so none is clicked stale and a slow
// read does not hold the page's lock.
const freshCandidates = (client: QueryClient, workId: string) =>
  void client.resetQueries({ queryKey: keys.allCandidates(workId) });

/** The film moved on elsewhere: it and its candidates are read again. */
export const rereadTimeline = (client: QueryClient, workId: string) =>
  Promise.all([
    client.invalidateQueries({ queryKey: keys.timeline(workId) }),
    client.resetQueries({ queryKey: keys.allCandidates(workId) }),
  ]);

/**
 * changeTimeline makes one edit, undo or redo on the revision given. Made,
 * the server's timeline goes into the cache, the candidates are read again
 * (not for a moved in point, which leaves them as they are), and it answers
 * that timeline. Refused, the data is put right before the
 * error is thrown as it came: a revision that moved on reads the timeline
 * again, and so does a step the server no longer has to undo or redo; a
 * revision moved on, or a beat the slot may no longer take (edit_refused),
 * reads the candidates again.
 */
export async function changeTimeline(
  client: QueryClient,
  workId: string,
  revision: number,
  change: Edit | "undo" | "redo",
): Promise<Timeline> {
  let timeline: Timeline;
  try {
    timeline = await (change === "undo"
      ? undoTimeline(workId, revision)
      : change === "redo"
        ? redoTimeline(workId, revision)
        : editTimeline(workId, revision, change));
  } catch (error) {
    const code = error instanceof APIError ? error.code : undefined;
    // The film changed elsewhere (PRD M10-1).
    if (code === "timeline_conflict" || code === "nothing_to_undo" || code === "nothing_to_redo")
      await client.invalidateQueries({ queryKey: keys.timeline(workId) });
    if (code === "timeline_conflict" || code === "edit_refused") freshCandidates(client, workId);
    throw error;
  }
  client.setQueryData(keys.timeline(workId), timeline);
  if (typeof change === "string" || change.kind !== "set_in_point") freshCandidates(client, workId);
  return timeline;
}

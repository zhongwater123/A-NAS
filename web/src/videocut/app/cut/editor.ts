// useEditor: every edit of the film, its undo and its redo go through one
// wrapper (docs/specs/venus.md#镜头操作). One at a time: while one is being
// made, or the film is not there to edit (生成中, 导出中), the next is
// refused. Each names the timeline's revision; a revision that moved on is
// read again (model/timeline.ts), and this opening's undo and redo are
// cleared. After an edit the timeline is the server's answer, the shot track
// turns to the first changed shot's part, the preview plays again from that
// shot, and the member is told what was done (app/shell/announce.ts).
//
// Undo and redo are the server's (timeline/undo, timeline/redo; the user's
// decision of 12-04), one step each (M6-5). Whether this opening may undo
// or redo is the page's own (useCutStore's history); the timeline's canUndo
// and canRedo only bound it.
import { useQueryClient } from "@tanstack/react-query";

import type { Edit } from "../../api/client";
import { changeTimeline, shotNow, timelineRevision } from "../../model/timeline";
import { trackShot } from "../../model/track";
import { type Announcement, useAnnounce } from "../shell/announce";
import { type History, noHistory, readOnly, refusal, useCut, useCutStore, useLocked } from "./cutStore";
import { useTimeline } from "./film";

// What each kind of change leaves this opening to undo and redo (the
// revision is the answer's, written with it).
const afterEdit = { undo: true, redo: false };
const afterUndo = { undo: false, redo: true };

export function useEditor(workId: string) {
  const store = useCutStore();
  const announce = useAnnounce();
  const client = useQueryClient();
  const locked = useLocked();
  const busy = useCut((state) => state.busy);
  const held = useCut(readOnly);
  const history = useCut((state) => state.history);
  // Watches the timeline the film page reads; it does not read it itself.
  const timeline = useTimeline(workId, false).data;
  // This opening's step holds only on the revision it was written on: a
  // timeline read again at another revision (changed elsewhere, read after
  // the network came back) has a step that is not this opening's.
  const ours = timeline !== undefined && timeline.revision === history.revision;
  const mayUndo = ours && history.undo && timeline.canUndo;
  const mayRedo = ours && history.redo && timeline.canRedo;

  // run makes one change, under the page's lock; it answers whether it was
  // made. done is what it tells; an edit PRD A.3 has no line for says nothing.
  // after is what this opening may then undo and redo; change is the edit,
  // undo or redo, as the page's events keep it once made (app/cut/track.ts).
  const run = async (
    done: Announcement | undefined,
    after: Omit<History, "revision">,
    change: Edit | "undo" | "redo",
  ): Promise<boolean> => {
    // No timeline read yet: there is nothing on the page to edit.
    const revision = timelineRevision(client, workId);
    if (revision === undefined) return false;
    return locked(
      async () => {
        const timeline = await changeTimeline(client, workId, revision, change);
        // The shot track turns to where the change is, and the preview plays
        // from the first shot changed; the selection stays.
        const first = timeline.changedSlots?.[0];
        const shot = timeline.shots.find((s) => s.slot === first);
        store.set({
          history: { ...after, revision: timeline.revision },
          ...(shot && { playhead: shot.start, activePart: shot.part }),
        });
        if (done) announce(done);
        // A swap of parts that found no new beat for some slots filled them
        // from another part of their videos: the member may replace them
        // (spec M6-3; the user's decision of 12-03, 待产品确认). Said of the
        // swap only, not again when it is redone.
        if (change !== "undo" && change !== "redo" && change.kind === "reorder_parts") {
          const unfilled = timeline.unfilledSlots?.length ?? 0;
          if (unfilled > 0) announce({ kind: "unfilled", count: unfilled });
          if (timeline.droppedAnchors) announce({ kind: "anchorsLeftOut", count: timeline.droppedAnchors });
        }
        trackShot(workId, change, timeline.changedSlots);
      },
      async ({ code }) => {
        // The film changed elsewhere: nothing of this opening is left to
        // undo or redo (PRD M10-1); model/timeline.ts read it again.
        if (code === "timeline_conflict") store.set({ history: noHistory });
        // The server has no step for it after all: neither has this opening.
        if (code === "nothing_to_undo") store.set({ history: { ...store.get().history, undo: false } });
        if (code === "nothing_to_redo") store.set({ history: { ...store.get().history, redo: false } });
      },
    );
  };

  const edit = (done: Announcement | undefined, change: Edit) => run(done, afterEdit, change);
  const undo = () => run({ kind: "edited", edit: "undo" }, afterUndo, "undo");
  const redo = () => run({ kind: "edited", edit: "redo" }, afterEdit, "redo");

  return {
    // at is a search result's hit frame (M8-2): the shot is taken around it.
    replace: (slot: number, beat: string, at?: number) =>
      edit(
        { kind: "edited", edit: "replace", slot },
        at === undefined ? { kind: "replace", slot, beat } : { kind: "replace", slot, beat, at },
      ),
    remove: (slot: number) => edit({ kind: "edited", edit: "remove", slot }, { kind: "remove", slot }),
    setInPoint: (slot: number, from: number) => edit(undefined, { kind: "set_in_point", slot, from }),
    // A shot card dragged onto another card of its part (12-08).
    moveShot: (slot: number, to: number) =>
      edit({ kind: "edited", edit: "move_shot", slot, to }, { kind: "move_shot", slot, to }),
    reorderParts: (from: number, to: number) =>
      edit({ kind: "edited", edit: "reorder_parts" }, { kind: "reorder_parts", from, to }),
    // 已导入素材 put in (M7-4), and a video from this computer put in once
    // uploaded and analysed (app/cut/localFootage.ts): each says it its own way.
    place: (slot: number, assetId: string) =>
      edit({ kind: "edited", edit: "place", slot }, { kind: "place", slot, assetId }),
    placeUploaded: (slot: number, assetId: string) =>
      edit({ kind: "edited", edit: "place_uploaded", slot }, { kind: "place", slot, assetId }),
    undo,
    redo,
    // The keys (Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y) say when there is nothing
    // to undo or redo, where the buttons are grey (PRD A.3). Where the lock
    // holds them back (an edit being made, an export, the sample), the
    // lock's reason is said instead.
    undoByKey: () => (mayUndo || refusal(store.get()) ? void undo() : announce({ kind: "nothingToUndo" })),
    redoByKey: () => (mayRedo || refusal(store.get()) ? void redo() : announce({ kind: "nothingToRedo" })),
    // A slot's shot as the cache has it when called, not when drawn: a move
    // of its in point sent after another edit ended must find what the slot
    // shows by then (#980 review).
    shotNow: (slot: number) => shotNow(client, workId, slot),
    canUndo: mayUndo && !held,
    canRedo: mayRedo && !held,
    busy,
    locked: held,
  };
}

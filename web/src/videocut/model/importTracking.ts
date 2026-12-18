import { currentSessionEpoch } from "../../api/client";
import { requestKey } from "../../api/requestKey";
import type { PageEvent } from "../api/client";
import { trackProjectEvent } from "../app/track";

interface Batch {
  id: string;
  target: string;
  session: number;
  start: number;
  files: number;
  pending: number;
  duration: number;
  failed: number;
  cancelled: number;
}

// Local reads can finish before 下一步. Send them under an opaque draft
// identity then, so the NAS can retain abandoned imports and associate late
// results with the correct work even if it has already been created.
export function createImportTracking(
  send: (target: string, event: PageEvent) => void = trackProjectEvent,
  now = Date.now,
) {
  const running = new Map<number, Batch>();
  let draft: { id: string; session: number } | undefined;

  function emit(batch: Batch, name: "import.start" | "import.done", at: number) {
    if (batch.session !== currentSessionEpoch()) return;
    const data = { importBatch: batch.id, files: batch.files };
    send(batch.target, {
      name,
      at: new Date(at).toISOString(),
      data:
        name === "import.start"
          ? data
          : {
              ...data,
              durationMs: Math.max(0, at - batch.start),
              footageSeconds: batch.duration,
              failedFiles: batch.failed,
              cancelledFiles: batch.cancelled,
            },
    });
  }

  function end(id: number, duration: number, failed: boolean, cancelled: boolean) {
    const batch = running.get(id);
    if (!batch) return;
    running.delete(id);
    batch.pending--;
    batch.duration += Number.isFinite(duration) ? Math.max(0, duration) : 0;
    if (failed) batch.failed++;
    if (cancelled) batch.cancelled++;
    if (batch.pending === 0) emit(batch, "import.done", now());
  }

  return {
    get draftId() {
      return draft?.session === currentSessionEpoch() ? draft.id : undefined;
    },

    begin(ids: number[], projectId?: string) {
      if (ids.length === 0) return;
      const session = currentSessionEpoch();
      let id: string;
      let target: string;
      try {
        id = requestKey();
        if (projectId) target = projectId;
        else {
          if (draft?.session !== session) draft = { id: "import:" + requestKey(), session };
          target = draft.id;
        }
      } catch {
        // Analytics must never interrupt an import.
        return;
      }
      const batch: Batch = {
        id,
        target,
        session,
        start: now(),
        files: ids.length,
        pending: ids.length,
        duration: 0,
        failed: 0,
        cancelled: 0,
      };
      for (const file of ids) {
        end(file, 0, false, true);
        running.set(file, batch);
      }
      emit(batch, "import.start", batch.start);
    },

    closeDraft(expected = draft?.id) {
      if (draft?.id === expected) draft = undefined;
    },

    replaceDraft(expected: string) {
      if (draft?.id === expected && draft.session === currentSessionEpoch()) {
        draft = { ...draft, id: "import:" + requestKey() };
      }
    },

    result(id: number, duration: number, failed: boolean) {
      end(id, duration, failed, false);
    },

    discard(ids: number[]) {
      for (const id of ids) end(id, 0, false, true);
    },

    clear() {
      for (const id of running.keys()) end(id, 0, false, true);
      draft = undefined;
    },
  };
}

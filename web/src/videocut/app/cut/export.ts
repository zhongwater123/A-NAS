// 导出 (M9-1) and a failed export told once with 重试 (M9-4).
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";

import type { Project } from "../../api/client";
import { startExport } from "../../model/export";
import { rereadTimeline } from "../../model/timeline";
import { exportedKey, workTold } from "../../model/told";
import { exportEnded, exportStarted } from "../../model/track";
import { keys } from "../../model/works";
import { failureOf, useAnnounce } from "../shell/announce";
import { downloadFilm } from "../shell/media";
import { useSetWork } from "../shell/works";
import { noHistory, useCutStore, useLocked } from "./cutStore";

const { tell } = workTold;

/**
 * An export asked of one revision of the film: onQueued once it renders,
 * onConflict when the film moved on meanwhile and is read again.
 */
export interface ExportRequest {
  baseRevision: number;
  onQueued: () => void;
  onConflict: () => void;
}

/**
 * 导出 (M9-1), from its button and from the 重试 of a failed export. It
 * runs under the page's lock (useLocked): refused while an edit is being
 * made, and the edits are locked from the click and stay locked once the
 * project is exporting (the shell turns the page read-only then, so there is
 * no moment between).
 * The sample's film is rendered in advance (the contract's exportVideoCutFilm):
 * its export changes nothing and locks nothing, so it is not held back as
 * the sample's edits are; the download starts at once, and the toast offers
 * it again, as after any export (app/shell/workAnnouncements.ts).
 * A work exported and not changed since answers exported, its film not
 * rendered again (the user's decision of 12-11): it downloads at once too,
 * its export.start and export.done marked reused. A film made on another
 * device since the page last read the work is downloaded and kept done here
 * alone. It is told before the page has it, so useWorkAnnouncements does not download
 * it again and useTracking keeps no second export.done for it.
 * start answers whether the export started; a refusal is told here, never
 * thrown. It stays the same function while the page does.
 * download starts the download of the film there is, and tells it. A film
 * is named as the page's downloadName says, if it does.
 */
export function useExport(workId: string) {
  const locked = useLocked();
  const store = useCutStore();
  const announce = useAnnounce();
  const setWork = useSetWork();
  const client = useQueryClient();
  const download = useCallback(
    (size: number | undefined, name = store.get().downloadName) => {
      downloadFilm(workId, name);
      announce({ kind: "exported", workId, size, name });
    },
    [workId, store, announce],
  );
  const start = useCallback(
    async (request?: ExportRequest) => {
      // A film there already: downloaded, told, and started and done at once.
      const deliver = (made: Project, reused: boolean) => {
        const exportedAt = made.film?.exportedAt;
        const size = made.film?.size;
        if (exportedAt) workTold.remember([exportedKey(workId, exportedAt)]);
        download(size);
        const mark = reused ? { reused } : {};
        exportStarted(workId, mark);
        exportEnded(workId, "export.done", { bytes: size, ...mark }, exportedAt);
      };
      if (store.get().sample) {
        let sample: Project;
        try {
          sample = await startExport(workId);
        } catch (error) {
          announce({ kind: "failed", failure: failureOf(error) });
          return false;
        }
        deliver(sample, false);
        return true;
      }
      return locked(
        async () => {
          const answer = await startExport(workId, request?.baseRevision);
          if (answer.state === "exported") {
            deliver(answer, true);
            setWork(answer);
            return;
          }
          // Kept before anything reads the project again, which may already
          // find the export done or failed (useTracking). Only an export that
          // began: a key repeated after an edit is answered with the project as
          // it is, which no export.done or export.fail would end (交叉评审 #1088).
          if (answer.state === "exporting") {
            request?.onQueued();
            exportStarted(workId);
          }
          setWork(answer);
          await client.invalidateQueries({ queryKey: keys.works });
        },
        async ({ code }) => {
          if (code !== "timeline_conflict") return;
          request?.onConflict();
          store.set({ history: noHistory });
          await rereadTimeline(client, workId);
        },
      );
    },
    [locked, store, announce, setWork, client, workId, download],
  );
  return { start, download };
}

// useExportFailure tells a failed export once, on this device ("told" by
// exportFailure.at), always with 重试: retrying has no limit (M9-4). The
// film page mounts it, under its store: a failed export has a film, so it
// always shows there, and 重试 goes through useExport, under the page's lock
// like every edit.
export function useExportFailure(work: Project) {
  const announce = useAnnounce();
  const { start } = useExport(work.id);
  const failed = work.exportFailure;
  useEffect(() => {
    if (!failed || !tell(`exportFailed:${work.id}:${failed.at}`)) return;
    announce({ kind: "exportFailed", reason: failed.reason, retries: failed.retries, retry: () => void start() });
  }, [work.id, failed, announce, start]);
}

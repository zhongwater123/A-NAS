// useWorkAnnouncements: what happens once when a project's state changes
// (only the shell mounts it, once; a failed export is useExportFailure's,
// below). A finished export and the files analysis left out are told once on
// this device, whether the page saw the work go on or opens the project
// later: "told" is remembered by the event itself (exportedAt, the files
// skipped). Each is an announcement (app/announce.ts): the View says it.
// No project state is the banner's: an interrupted upload is said where the
// page shows its progress (PRD A.2), queueing in M5-1's estimate line, and a
// download to start by hand is 下载 beside 导出 in the film page's top bar
// (M9-1). An upload that does not move is (UploadStallBanner.tsx).
import { useEffect, useRef } from "react";

import type { Project } from "../api/client";
import { hasFilm } from "../lib/pages";
import { exportedKey, workTold } from "../model/told";
import { useAnnounce } from "./announce";
import { useExport } from "./features";
import { downloadFilm } from "./media";

const making = new Set<Project["state"]>(["uploading", "queued", "generating"]);
const { tell } = workTold;

export function useWorkAnnouncements(work: Project | undefined) {
  const announce = useAnnounce();
  const before = useRef<Project | undefined>(undefined);

  useEffect(() => {
    if (!work) return;
    const last = before.current?.id === work.id ? before.current : undefined;
    before.current = work;

    if (last && making.has(last.state) && work.state === "ready") announce({ kind: "generated" });
    if (hasFilm(work.state) && work.progress.fewAssets && tell(`fewAssets:${work.id}`)) announce({ kind: "fewAssets" });
    if (work.progress.skipped > 0 && hasFilm(work.state)) {
      if (tell(`skipped:${work.id}:${work.progress.skipped}`)) {
        announce({ kind: "skipped", count: work.progress.skipped });
      }
    }

    // Seen to finish on this page: it downloads by itself, and the toast
    // offers it again. Finished while the page was not open: nothing starts
    // by itself; 下载 in the top bar has it (docs/specs/venus-cut.md#导出与反馈m9).
    // 导出 answered with the film there is downloads it itself (useExport).
    const film = work.film;
    if (work.state === "exported" && film?.exportedAt && tell(exportedKey(work.id, film.exportedAt)) && last) {
      downloadFilm(work.id);
      announce({ kind: "exported", workId: work.id, size: film.size });
    }
  }, [work, announce]);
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

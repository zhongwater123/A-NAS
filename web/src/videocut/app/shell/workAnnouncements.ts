// useWorkAnnouncements: what happens once when a project's state changes
// (only the shell mounts it, once; a failed export is the film page's
// useExportFailure, app/cut/export.ts). A finished export and the files analysis left out are told once on
// this device, whether the page saw the work go on or opens the project
// later: "told" is remembered by the event itself (exportedAt, the files
// skipped). Each is an announcement (app/shell/announce.ts): the View says it.
// No project state is the banner's: an interrupted upload is said where the
// page shows its progress (PRD A.2), queueing in M5-1's estimate line, and a
// download to start by hand is 下载 beside 导出 in the film page's top bar
// (M9-1). An upload that does not move is (UploadStallBanner.tsx).
import { useEffect, useRef } from "react";

import type { Project } from "../../api/client";
import { hasFilm } from "../../lib/pages";
import { exportedKey, workTold } from "../../model/told";
import { useAnnounce } from "./announce";
import { downloadFilm } from "./media";

const making = new Set<Project["state"]>(["uploading", "queued", "generating"]);
const { tell } = workTold;

// ownsExport is whether the shell tells a film made and downloads an export it
// saw finish: not where the film page does both itself (screens/cut/CutPage.tsx
// says 生成完成 once the first frame shows, and RenderFilm downloads in the
// window that asked for the export alone).
export function useWorkAnnouncements(work: Project | undefined, ownsExport = true) {
  const announce = useAnnounce();
  const before = useRef<Project | undefined>(undefined);

  useEffect(() => {
    if (!work) return;
    const last = before.current?.id === work.id ? before.current : undefined;
    before.current = work;

    if (ownsExport && last && making.has(last.state) && work.state === "ready") announce({ kind: "generated" });
    if (hasFilm(work.state) && work.progress.fewAssets && tell(`fewAssets:${work.id}`)) announce({ kind: "fewAssets" });
    // Both hold of a film too short for its shortest length: the pictures are
    // the reason then, and one announcement says it.
    const { shortened, fewGoodPictures } = work.progress;
    if (hasFilm(work.state) && (shortened || fewGoodPictures)) {
      const kind = fewGoodPictures ? "fewGoodPictures" : "shortened";
      if (tell(`${kind}:${work.id}`)) announce({ kind });
    }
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
    if (
      ownsExport &&
      work.state === "exported" &&
      film?.exportedAt &&
      tell(exportedKey(work.id, film.exportedAt)) &&
      last
    ) {
      downloadFilm(work.id);
      announce({ kind: "exported", workId: work.id, size: film.size });
    }
  }, [work, announce, ownsExport]);
}

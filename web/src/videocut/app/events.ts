// useWorkEvents: what happens once when a project's state changes (only the
// shell mounts it, once; a failed export is useExportFailure's, below). A
// finished export and the files analysis left out are told once on this
// device, whether the page saw the work go on or opens the project later:
// "told" is remembered by the event itself (exportedAt, the files skipped).
// No project state is the banner's: an interrupted upload is said where the
// page shows its progress (PRD A.2), queueing in M5-1's estimate line, and a
// download to start by hand is 下载 beside 导出 in the film page's top bar
// (M9-1). An upload that does not move is (useUploadStallBanner).
import { useEffect, useRef } from "react";

import type { Project } from "../api/client";
import { hasFilm } from "../lib/pages";
import { useBanner } from "../ui/Banner";
import { messages } from "../ui/messages";
import { useToast } from "../ui/Toast";
import { useExport, useUploadStall } from "./features";
import { downloadTold } from "./media";
import { exportedKey, workTold } from "./told";

const making = new Set<Project["state"]>(["uploading", "queued", "generating"]);
const { tell } = workTold;

export function useWorkEvents(work: Project | undefined, legacyDownload = true) {
  const toast = useToast();
  const before = useRef<Project | undefined>(undefined);

  useEffect(() => {
    if (!work) return;
    const last = before.current?.id === work.id ? before.current : undefined;
    before.current = work;

    // The refinement screen announces completion once its first frame is visible.
    if (legacyDownload && last && making.has(last.state) && work.state === "ready") toast(messages.generated);
    if (hasFilm(work.state) && work.progress.fewAssets && tell(`fewAssets:${work.id}`)) toast(messages.fewAssets);
    // Both hold of a film too short for its shortest length: the pictures are
    // the reason then, and one toast says it.
    const { shortened, fewGoodPictures } = work.progress;
    if (hasFilm(work.state) && (shortened || fewGoodPictures)) {
      const said = fewGoodPictures ? "fewGoodPictures" : "shortened";
      if (tell(`${said}:${work.id}`)) toast(messages[said]);
    }
    if (work.progress.skipped > 0 && hasFilm(work.state)) {
      if (tell(`skipped:${work.id}:${work.progress.skipped}`)) toast(messages.skipped(work.progress.skipped));
    }

    // Seen to finish on this page: it downloads by itself, and the toast
    // offers it again. Finished while the page was not open: nothing starts
    // by itself; 下载 in the top bar has it (docs/specs/venus-cut.md#导出与反馈m9).
    // 导出 answered with the film there is downloads it itself (useExport).
    const film = work.film;
    if (
      legacyDownload &&
      work.state === "exported" &&
      film?.exportedAt &&
      tell(exportedKey(work.id, film.exportedAt)) &&
      last
    ) {
      downloadTold(toast, work.id, film.size);
    }
  }, [work, toast, legacyDownload]);
}

// useUploadStallBanner says why the project's upload does not move, while
// it does not (useUploadStall), on whichever page the project shows.
export function useUploadStallBanner(workId: string) {
  const banner = useBanner();
  const stall = useUploadStall(workId);
  useEffect(() => {
    if (stall) banner.show({ key: "stall", text: stall });
    else banner.hide("stall");
  }, [banner, stall]);
  useEffect(() => () => banner.hide("stall"), [banner, workId]);
}

// CONTACT_FROM is from which failure in a row a failed export also says to
// contact us: the third (retries counts the retries before this failure).
const CONTACT_FROM = 3;

// useExportFailure tells a failed export once, on this device ("told" by
// exportFailure.at), always with 重试: retrying has no limit (M9-4). From
// the third failure in a row it also says to contact us. The film page
// mounts it, under its store: a failed export has a film, so it always shows
// there, and 重试 goes through useExport, under the page's lock like every edit.
export function useExportFailure(work: Project) {
  const toast = useToast();
  const { start } = useExport(work.id);
  const failed = work.exportFailure;
  useEffect(() => {
    if (!failed || !tell(`exportFailed:${work.id}:${failed.at}`)) return;
    // 导出失败 · 原因, as PRD A.3 and the prototype write it.
    const text = exportFailureText(failed);
    toast(text, { label: messages.retry, run: () => void start() });
  }, [work.id, failed, toast, start]);
}

export function exportFailureText(failed: NonNullable<Project["exportFailure"]>) {
  const reason = `${messages.exportFailed} · ${messages.exportFailureReason[failed.reason]}`;
  return failed.retries + 1 >= CONTACT_FROM ? `${reason} · ${messages.tooManyRetries}` : reason;
}

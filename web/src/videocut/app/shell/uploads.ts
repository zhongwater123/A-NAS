// The desktop's Venus upload as the window sees it (model/venusUpload.ts,
// model/uploads.ts): the name its uploads have in the transfer center,
// whether this tab uploads a project's files, going on after an interruption,
// how far it is, and why an upload does not move.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";

import type { Project } from "../../api/client";
import { ResumeSelectionChanged } from "../../model/localImport";
import { resumeWithFiles, uploadAfter } from "../../model/prepare";
import {
  queuedUploads,
  subscribeQueue,
  subscribeUploads,
  type UploadStall,
  uploadEstimate,
  uploadingHere,
  uploadStall,
} from "../../model/uploads";
import { setUploadLabel, venusUpload } from "../../model/venusUpload";
import { failureOf, useAnnounce } from "./announce";
import { useSetWork } from "./works";

/**
 * The name Venus's uploads have in the transfer center, in the View's words:
 * the window gives it as it mounts, before any upload, which only a window
 * starts (docs/specs/videocut-web-layers.md, D1).
 */
export function useUploadLabel(label: string) {
  useEffect(() => setUploadLabel(label), [label]);
}

/**
 * Whether this tab uploads a project's files and goes on by itself
 * (venusUpload.ts): not stopped on a failure the member must mend. Its
 * interruption then stays on the film page, unsaid (lib/pages.ts).
 */
export function useUploadingHere(workId: string) {
  return useSyncExternalStore(venusUpload.subscribe, () => uploadingHere(workId));
}

export type { UploadStall };

/**
 * Why this tab's upload of a project does not move (model/uploads.ts's
 * uploadStall), while it does not. The View says it (UploadStallBanner.tsx).
 */
export function useUploadStall(workId: string): UploadStall | undefined {
  return useSyncExternalStore(subscribeUploads, () => uploadStall(workId));
}

/**
 * The upload of the selected files, as the desktop's Venus upload has it
 * in this tab (venusUpload.ts): state is undefined where this tab uploads
 * nothing for the project. resume goes on after an interruption (继续上传,
 * 重新选择文件继续), and the upload with it, with the files this tab has.
 */
export function useUpload(work: Project) {
  const announce = useAnnounce();
  const uploads = useSyncExternalStore(venusUpload.subscribe, venusUpload.getSnapshot);
  const client = useQueryClient();
  const setWork = useSetWork();
  const resume = useMutation({
    mutationFn: ({ chosen, confirmedMissing }: { chosen: File[]; confirmedMissing: readonly string[] }) =>
      resumeWithFiles(client, work, chosen, confirmedMissing),
    onError(error) {
      if (error instanceof ResumeSelectionChanged) return announce({ kind: "resumeSelectionChanged" });
      const failure = failureOf(error);
      announce(failure.code === "nothing_selected" ? { kind: "resumeNeedsOriginal" } : { kind: "failed", failure });
    },
    onSuccess({ project, added, failed, skipped }) {
      if (added.format || added.tooLarge || added.overLimit || failed || skipped) {
        announce({
          kind: "filesSkipped",
          format: added.format,
          tooLarge: added.tooLarge,
          overLimit: added.overLimit,
          unreadable: failed,
          skipped,
        });
      }
      setWork(uploadAfter(project));
    },
  });
  return {
    state: uploads[work.id],
    resume: (chosen: File[], confirmedMissing: readonly string[] = []) => resume.mutate({ chosen, confirmedMissing }),
    resuming: resume.isPending,
    /** Tries the upload again now. */
    retry: () => venusUpload.retry(work.id),
    /** Whether it has failed as of now, for after a wait, when state is the last render's. */
    failedNow: () => Boolean(venusUpload.getSnapshot()[work.id]?.failure),
    /** Leaves the upload to go on later; what was sent is kept. */
    leave: () => void venusUpload.leave(work.id),
  };
}

/** How much of a project's upload is done, and about how many seconds are left while it moves. */
export function useUploadEstimate(work: Project) {
  return uploadEstimate(work, useSyncExternalStore(subscribeQueue, queuedUploads));
}

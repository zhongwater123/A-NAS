// The prepare page's files (M3): 勾选 and 星标, each file as this tab has it,
// and the upload of the selected files.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import type { Project } from "../../api/client";
import { type LocalImport, localImport, missingFiles, noneHere, ResumeSelectionChanged } from "../../model/localImport";
import { resumeWithFiles, selectionMutation, uploadAfter } from "../../model/prepare";
import { venusUpload } from "../../model/venusUpload";
import type { SelectionChange } from "../../model/works";
import { failureOf, useAnnounce } from "../shell/announce";
import { useAfterSkip, useEntryOf, useLocalFiles } from "../shell/localFiles";
import { useSay } from "../shell/say";
import { useSetWork } from "../shell/works";

/**
 * 勾选 and 星标 (M3-3), saved as they change. The page shows a change at
 * once, and keeps showing it while it is saved (works.ts adds the changes
 * not answered yet to whatever the server answers), so a second click
 * reads the first. The changes go one after another, as they were made;
 * only the answer to the last goes into the cache, and a refusal reads the
 * project again for what the server has.
 */
export function useSelection(workId: string) {
  const say = useSay();
  const client = useQueryClient();
  const mutation = useMutation(selectionMutation(client, workId));
  return {
    select: (fileId: string, selected: boolean) => mutation.mutateAsync([{ fileId, selected }]),
    star: (fileId: string, starred: boolean) => mutation.mutateAsync([{ fileId, starred }]),
    // Several at once, all or none: a whole day, or a star that selects too.
    // A refusal, as a sixth star, is said here, never thrown at the page; it
    // answers the project as saved, or nothing where the server did not take
    // the change.
    change: (files: SelectionChange[]) => say(mutation.mutateAsync(files)),
    saving: mutation.isPending,
  };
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
    resumeMissing: (chosen: File[]) => localImport.resumeMissing(work, chosen),
    resume: (chosen: File[], confirmedMissing: readonly string[] = []) => resume.mutate({ chosen, confirmedMissing }),
    resuming: resume.isPending,
  };
}

/**
 * Whether this tab has none of the files a project would upload (noneHere
 * in localImport.ts), for a page that needs only that: it is drawn again
 * when the answer changes, not as each file is read.
 */
export function useNoneHere(work: Project, store: LocalImport = localImport) {
  return useSyncExternalStore(store.subscribe, () => noneHere(work, store.getSnapshot().entries));
}

/**
 * A project's files as this tab has them (M3): each file's local entry
 * (its first frame, its reading), the files not found here after a reload,
 * and 添加素材, 重试, 跳过 and 重新选择文件.
 */
export function useProjectFiles(work: Project) {
  const { entries, minutesLeft } = useLocalFiles();
  const afterSkip = useAfterSkip();
  const said = useSay();
  const entryOf = useEntryOf(entries, work.id);
  return {
    // This tab has none of the files to upload, as after a reload: they are
    // wanted again (重新选择文件继续).
    noneHere: noneHere(work, entries),
    minutesLeft: minutesLeft[work.id],
    entryOf,
    missing: missingFiles(work, entries),
    add: (files: File[]) => said(localImport.addToProject(work.id, files, work.fileCount)),
    // Whether it read; asked again while it reads, it answers the same.
    retry: (key: string) => localImport.retry(key, work.id),
    // Whether the file was taken out: "deleted" when it was the last and
    // the project went with it (useAfterSkip), so that the page says
    // nothing of skipping (#952); false when refused.
    skip: (fileId: string, key = "") =>
      said(
        localImport.skip(work.id, fileId, key).then((left) => {
          afterSkip(work.id, left);
          return left ? ("skipped" as const) : ("deleted" as const);
        }),
      ).then((done) => done ?? false),
    rechoose: (files: File[]) => localImport.rechoose(work, files),
  };
}

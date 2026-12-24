// The prepare page's files (M3): 勾选 and 星标, each file as this tab has it,
// and the files refused when some were added.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import type { Project } from "../../api/client";
import { importIssuesQuery, importingFiles, type Rejection, setImportIssues } from "../../model/importBatch";
import { type LocalImport, localImport, missingFiles, missingSelectedCount } from "../../model/localImport";
import { selectionMutation } from "../../model/prepare";
import type { SelectionChange } from "../../model/works";
import { useAfterSkip, useEntryOf, useLocalFiles } from "../shell/localFiles";
import { useSay } from "../shell/say";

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
    // Several at once, all or none: a whole day, or an explicit uncheck and unstar.
    // A refusal, as a sixth star, is said here, never thrown at the page; it
    // answers the project as saved, or nothing where the server did not take
    // the change.
    change: (files: SelectionChange[]) => say(mutation.mutateAsync(files)),
    saving: mutation.isPending,
  };
}

/**
 * How many of the files a project would upload this tab has not got, as after
 * a reload, for a page that needs only that: it is drawn again when the
 * answer changes, not as each file is read.
 */
export function useMissingSelected(work: Project, store: LocalImport = localImport) {
  return useSyncExternalStore(store.subscribe, () => missingSelectedCount(work, store.getSnapshot().entries));
}

/**
 * Whether files of the project are still to be read, and whether the member
 * paused the reading (暂停导入), for a page that needs only that: like
 * useMissingSelected, drawn again when an answer changes.
 */
export function useImporting(work: Project, store: LocalImport = localImport) {
  return {
    importing: useSyncExternalStore(store.subscribe, () => importingFiles(work, store.getSnapshot().entries)),
    paused: useSyncExternalStore(store.subscribe, () => Boolean(store.getSnapshot().batches.get(work.id)?.paused)),
  };
}

/** How many this tab has not got of the files of a project as just saved, read when called. */
export const missingSelectedNow = (work: Project, store: LocalImport = localImport) =>
  missingSelectedCount(work, store.getSnapshot().entries);

/**
 * The files refused when files were added, kept with the project while the
 * window is open, and those the server refused since, kept with the tab.
 */
export function useImportIssues(workId: string) {
  const client = useQueryClient();
  const { refused } = useLocalFiles();
  const picked = useQuery(importIssuesQuery(workId)).data;
  return {
    issues: [...picked, ...(refused.get(workId) ?? [])],
    add: (issues: Rejection[]) => setImportIssues(client, workId, (old) => [...old, ...issues]),
    clear: () => {
      setImportIssues(client, workId, () => []);
      localImport.dismissRefused(workId);
    },
  };
}

/**
 * Which of the files to upload this tab cannot read, looked at before an
 * interrupted upload goes on: a file chosen earlier may have moved since.
 * Only the latest check answers, and only while the component that asked is
 * on screen, so that no older one opens a question or resumes the upload.
 */
export function useResumeCheck(work: Project) {
  const { mutate, isPending } = useMutation({
    mutationFn: (chosen: File[]) => localImport.resumeMissing(work, chosen),
  });
  return {
    check: (chosen: File[], onAnswer: (missing: string[]) => void) => mutate(chosen, { onSuccess: onAnswer }),
    checking: isPending,
  };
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
    // How many of the files to upload this tab has not got, as after a
    // reload: they are wanted again.
    missingSelected: missingSelectedCount(work, entries),
    minutesLeft: minutesLeft[work.id],
    entryOf,
    missing: missingFiles(work, entries),
    add: (files: File[]) => said(localImport.addToProject(work.id, files, work.fileCount)),
    // 停止导入: the files of the batch not read are taken out; undefined when
    // the project went with them.
    cancelBatch: async (files: Project["files"]) => {
      const left = await localImport.cancelBatch(work.id, files);
      afterSkip(work.id, left);
      return left;
    },
    // 暂停 and 继续 the reading, and a batch of failed files read again.
    pause: (stop: boolean) => localImport.pause(work.id, stop),
    beginRetry: (keys: string[]) => localImport.beginRetry(work.id, keys),
    // Whether it read; asked again while it reads, it answers the same.
    retry: (key: string) => localImport.retry(key, work.id),
    // Whether the file was taken out: "deleted" when it was the last and
    // the project went with it (useAfterSkip), so that the page says
    // nothing of skipping (#952); false when refused. ignoreAllFailed takes
    // out every failed file, and keeps the project though none is left.
    skip: (fileId: string, key = "", ignoreAllFailed = false) =>
      said(
        localImport.skip(work.id, fileId, key, ignoreAllFailed).then((left) => {
          afterSkip(work.id, left);
          return left ? ("skipped" as const) : ("deleted" as const);
        }),
      ).then((done) => done ?? false),
    rechoose: (files: File[]) => localImport.rechoose(work, files),
  };
}

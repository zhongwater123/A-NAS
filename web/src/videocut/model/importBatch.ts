// What a pick, a drop or a folder brings, sorted before a project takes it:
// the files to add, those that restore a missing original, and those refused.
import { type QueryClient, queryOptions } from "@tanstack/react-query";

import type { PickedFile } from "../../lib/pickedFiles";
import type { Project } from "../api/client";
import { refusal } from "../lib/localRead";
import { type Batch, keyOf, type LocalEntry, MAX_FILES, projectFileKey, type Refused } from "./localImport";
import { keys } from "./works";

export type Rejection = { name: string; reason: "format" | "empty" | "too_large" | "read" | Refused["reason"] };
export function inspectBatch(picked: PickedFile[], work?: Project, roots?: number, recoverable?: ReadonlySet<string>) {
  const known = new Set(work?.files.map(projectFileKey));
  const missing = new Set(recoverable);
  const restored: File[] = [];
  const files: File[] = [];
  const rejected: Rejection[] = [];
  const root = picked[0]?.directories[0];
  const folderName =
    root && (roots ?? 1) === 1 && picked.every((item) => item.directories[0] === root) ? root : undefined;
  for (const { file, directories } of picked) {
    if (
      directories.length &&
      (/^\.|^(thumbs\.db|desktop\.ini)$/i.test(file.name) ||
        (!file.type.startsWith("video/") &&
          !/\.(mp4|mov|m4v|avi|mkv|webm|mpeg|mpg|3gp|mts|m2ts|wmv|flv|ts)$/i.test(file.name)))
    )
      continue;
    const reason = file.size === 0 ? "empty" : refusal(file);
    if (reason) {
      rejected.push({ name: file.name, reason });
      continue;
    }
    const key = keyOf(file, file.lastModified);
    // A failed original already has a slot. Reattach it once, without
    // charging it against the remaining capacity for newly added files.
    if (missing.delete(key)) restored.push(file);
    else if (!known.has(key)) {
      files.push(file);
      known.add(key);
    }
  }
  return { files, restored, rejected, folderName, over: files.length + (work?.fileCount ?? 0) > MAX_FILES };
}

// Reattaching a known file after a reload only rebuilds its poster. The NAS
// already has its metadata, so it must not block an upload.
export function importingFiles(work: Project, entries: readonly LocalEntry[]) {
  if (work.files.some((f) => !f.read)) return true;
  const failed = new Set(work.files.filter((f) => f.readFailed).map(projectFileKey));
  return entries.some(
    (e) => e.projectId === work.id && failed.has(e.key) && (e.state === "waiting" || e.state === "reading"),
  );
}

export function batchProgress(work: Project, batch?: Batch, entries: readonly LocalEntry[] = []) {
  const retrying = new Set(
    entries
      .filter((e) => e.projectId === work.id && (e.state === "reading" || e.state === "waiting"))
      .map((e) => e.key),
  );
  const keys = batch && new Set(batch.keys);
  const files = work.files.filter((file) => !keys || keys.has(projectFileKey(file)));
  const pending = files.filter((file) => !file.read || (file.readFailed && retrying.has(projectFileKey(file))));
  const ready = files.filter((file) => file.read && !file.readFailed).length;
  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  const remaining = pending.reduce((sum, f) => sum + f.size, 0);
  const elapsed = batch ? (Date.now() - batch.since) / 1000 : 0;
  const estimate =
    bytes > remaining && remaining > 0 && elapsed >= 1 && !batch?.paused
      ? (remaining * elapsed) / (bytes - remaining)
      : undefined;
  return {
    pending,
    ready,
    total: files.length,
    estimate,
    percent: bytes ? Math.min(pending.length ? 99 : 100, Math.floor((100 * (bytes - remaining)) / bytes)) : undefined,
  };
}

// Validation failures have no server file ID. Keep them with the work for
// the lifetime of this window, including navigation back to the start page.
export const importIssuesQuery = (workId: string) =>
  queryOptions<Rejection[]>({
    queryKey: [...keys.work(workId), "importIssues"],
    queryFn: () => [],
    enabled: false,
    gcTime: Infinity,
    initialData: [],
  });

/** Changes what importIssuesQuery keeps. */
export const setImportIssues = (client: QueryClient, workId: string, change: (old: Rejection[]) => Rejection[]) =>
  client.setQueryData<Rejection[]>([...keys.work(workId), "importIssues"], (old) => change(old ?? []));

import type { PickedFile } from "../lib/pickedFiles";

export type DropIssue =
  | { kind: "file" | "folder"; path: string[] }
  | { kind: "item"; path?: string[]; position?: number };

export interface FolderDropScan {
  files: PickedFile[];
  issues: DropIssue[];
}

type Result = PickedFile | { issue: DropIssue };
type Offered = Result | { entry: FileSystemEntry };
type Work = Result | { entry: FileSystemFileEntry; directories: string[] };

// The legacy strict reader for media is deliberately separate. File Manager
// needs to retain good entries and ask whether a partial selection is wanted.
function offeredBy(transfer: DataTransfer): Offered[] {
  const items = Array.from(transfer.items ?? []).filter((item) => item.kind === "file");
  const files = Array.from(transfer.files ?? []);
  if (!items.length) return files.map((file) => ({ file, directories: [] }));
  // Capture handles and the plain-file fallback before the drop event ends.
  return items.map((item, index) => {
    const entry = item.webkitGetAsEntry?.();
    if (entry) return { entry };
    const file = item.getAsFile() ?? (files.length === items.length ? files[index] : undefined);
    return file ? { file, directories: [] } : { issue: { kind: "item", position: index + 1 } };
  });
}

// The browser doesn't let us abort an entry callback. Stop *waiting* when
// the scan is retired and ignore a callback that may still arrive.
function read<T>(
  signal: AbortSignal,
  start: (value: (item: T) => void, failed: (error?: unknown) => void) => void,
): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const settle = (value: T | undefined) => {
      signal.removeEventListener("abort", fail);
      resolve(value);
    };
    const fail = () => settle(undefined);
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener("abort", fail, { once: true });
    try {
      start(settle, fail);
    } catch (error) {
      signal.removeEventListener("abort", fail);
      reject(error);
    }
  });
}

async function* walk(
  entry: FileSystemEntry,
  directories: string[],
  signal: AbortSignal,
  active: () => boolean,
): AsyncGenerator<Work> {
  if (!active()) return;
  if (entry.isFile) {
    yield { entry: entry as FileSystemFileEntry, directories };
    return;
  }
  const path = [...directories, entry.name];
  if (!entry.isDirectory) {
    yield { issue: { kind: "item", path } };
    return;
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  // A browser may return many pieces. Never issue overlapping reads on a
  // reader or discard pieces already enumerated if a later read fails.
  while (active()) {
    const piece = await read<FileSystemEntry[]>(signal, (value, fail) => reader.readEntries(value, fail));
    if (!active()) return;
    if (!piece) {
      yield { issue: { kind: "folder", path } };
      return;
    }
    if (!piece.length) return;
    for (const child of piece) {
      if (!active()) return;
      yield* walk(child, path, signal, active);
    }
  }
}

const maxFileReads = 8;

export async function scanFolderDrop(
  transfer: DataTransfer,
  signal: AbortSignal,
  active: () => boolean = () => !signal.aborted,
): Promise<FolderDropScan> {
  const report: FolderDropScan = { files: [], issues: [] };
  const roots = offeredBy(transfer);
  const pending: Promise<Result | { unexpected: unknown }>[] = [];
  const flush = async () => {
    // Outputs keep traversal order even if callbacks finish out of order.
    for (const result of await Promise.all(pending.splice(0))) {
      if ("unexpected" in result) throw result.unexpected;
      if ("issue" in result) report.issues.push(result.issue);
      else report.files.push(result);
    }
  };
  const start = async (work: Work): Promise<Result | { unexpected: unknown }> => {
    if (!("entry" in work)) return work;
    const { entry, directories } = work;
    try {
      const file = await read<File>(signal, (value, fail) => entry.file(value, fail));
      return file ? { file, directories } : { issue: { kind: "file", path: [...directories, entry.name] } };
    } catch (unexpected) {
      // Only documented read callbacks give a known partial failure. Store an
      // unexpected exception here so it can't reject before flush joins it.
      return { unexpected };
    }
  };
  for (const root of roots) {
    if (!active()) break;
    if ("entry" in root) {
      for await (const work of walk(root.entry, [], signal, active)) {
        if (!active()) break;
        pending.push(start(work));
        if (pending.length >= maxFileReads) await flush();
      }
    } else {
      pending.push(start(root));
      if (pending.length >= maxFileReads) await flush();
    }
  }
  await flush();
  return report;
}

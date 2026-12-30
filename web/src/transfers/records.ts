import { client } from "../api/client";
import { receipt } from "../api/receipt";
import { cancelTransfer, removeTransfer, type Transfer } from "./api";
import {
  hasFailedReceipt,
  type LocalUpload,
  settledPhases,
  type TransferSnapshot,
  type TransferStore,
  type UploadBatch,
  type UploadTarget,
  unfinishedPhases,
  unknownOutcome,
} from "./store";

// What the transfer center does to transfers the NAS keeps: removing a
// record, clearing the history and canceling from the list. A write that
// failed is told by TransferStore.tellFailure. Only that window uses these, so
// they load with it and not with the desktop.

const clearFinishedTransfers = (signal: AbortSignal) => receipt(client.DELETE("/api/v1/transfers", { signal }), 204);

// A bulk delete is evaluated at the NAS when it arrives. It could erase a
// receipt even if the browser only asks to cancel *after* starting the delete.
export function historyClearBlock(snapshot: TransferSnapshot) {
  if (snapshot.uploads.some((item) => item.phase === "canceling")) return "还有上传正在取消。结束后可以清除记录。";
  const active = snapshot.uploads.some((upload) => {
    if (upload.target.destination) return false;
    if (upload.phase === "running") return true;
    if (!upload.transferId) return false;
    return unfinishedPhases.includes(upload.phase) || (upload.phase === "failed" && !hasFailedReceipt(upload));
  });
  if (active) return "文件上传尚未结束。可单条移除记录，上传结束后再清除全部。";
  // Keep failed-read records for reference, but do not use them to admit a bulk write.
  if (snapshot.listError) return "传输列表未更新。读取成功后可以清除记录。";
}
// Another write under way also holds the button, without a hint.
export const historyClearHeld = (snapshot: TransferSnapshot) =>
  snapshot.clearing || snapshot.busy.size > 0 || Boolean(historyClearBlock(snapshot));

export async function dismiss(store: TransferStore, key: string) {
  const { uploads, external, server } = store.getSnapshot();
  const local = uploads.find((upload) => upload.key === key || upload.transferId === key);
  if (local && !settledPhases.includes(local.phase)) return;
  const id = local?.transferId ?? key;
  if (
    external.some((item) => item.key === key) ||
    (local && (!local.transferId || local.target.destination || unknownOutcome(local)))
  ) {
    store.set({
      uploads: uploads.filter((item) => item !== local),
      external: external.filter((item) => item.key !== key),
    });
    store.pruneBatches();
    return;
  }
  // A list read before the upload ended is not the record being removed.
  if (!local && !server.some((item) => item.id === id && item.finishedAt)) return;
  await store.write(
    id,
    (signal) => removeTransfer(id, signal),
    () => {
      const current = store.getSnapshot();
      store.set({
        uploads: current.uploads.filter((item) => item.transferId !== id),
        server: current.server.filter((item) => item.id !== id),
      });
      store.pruneBatches();
    },
  );
}

export async function clearFinished(store: TransferStore) {
  if (historyClearHeld(store.getSnapshot())) return;
  const { signal } = store.following;
  const signedIn = store.signedIn();
  // A failed upload stays with the active ones until it is sent again or removed.
  const finished = ({ phase }: LocalUpload) => settledPhases.includes(phase) && phase !== "failed";
  const before = store.getSnapshot();
  const uploads = new Set(before.uploads.filter(finished).map((upload) => upload.key));
  const external = new Set(before.external.filter((upload) => settledPhases.includes(upload.phase)));
  store.set({ clearing: true, notice: undefined });
  try {
    await clearFinishedTransfers(signal);
    if (signedIn()) {
      const current = store.getSnapshot();
      store.set({
        // One sent again meanwhile is no longer finished.
        uploads: current.uploads.filter((upload) => !uploads.has(upload.key) || !finished(upload)),
        external: current.external.filter((upload) => !external.has(upload)),
      });
      store.pruneBatches();
      // The NAS decides which transfers were finished when DELETE ran.
      await store.refresh();
    }
  } catch (error) {
    await store.tellFailure(error, signedIn);
  }
  if (signal.aborted) return;
  store.set({ clearing: false });
  store.schedule();
}

export async function cancelServer(store: TransferStore, id: string) {
  await store.write(
    id,
    (signal) => cancelTransfer(id, signal),
    (transfer) => transfer && store.merge(transfer),
  );
}

export function resumableUploads(snapshot: TransferSnapshot) {
  const owned = new Set(snapshot.uploads.map((upload) => upload.transferId));
  return snapshot.server.filter(
    (transfer) =>
      transfer.direction === "upload" &&
      (transfer.state === "paused" || transfer.state === "interrupted") &&
      !owned.has(transfer.id) &&
      !snapshot.busy.has(transfer.id),
  );
}

// reattach resumes uploads a closed or reloaded page left on the NAS: the
// browser may only read files the user picks again, so the picked files are
// matched by name, size and modification time.
export function reattach(store: TransferStore, files: File[], offered?: Transfer[]) {
  const current = resumableUploads(store.getSnapshot());
  // A poll can replace a task or remove one side of an ambiguity while
  // the system file picker is open. Match against both sets, but only
  // resume IDs that are still available and were originally offered.
  const initial = new Map((offered ?? current).map((item) => [item.id, item]));
  const available = new Set<string>();
  for (const item of current) {
    if (initial.has(item.id)) available.add(item.id);
    initial.set(item.id, item);
  }
  // Count both sides before resuming anything. Legacy records without a
  // modification time still compete with any file of the same name and size.
  const key = (name: string, size: number, modified?: number) => JSON.stringify([name, size, modified || null]);
  const groups = new Map<string, { transfer: Transfer; count: number; picked: number }>();
  for (const transfer of initial.values()) {
    const signature = key(transfer.name, transfer.totalBytes, transfer.lastModified);
    const group = groups.get(signature);
    if (group) group.count++;
    else groups.set(signature, { transfer, count: 1, picked: 0 });
  }
  const picked = files.map((file) => {
    const legacy = groups.get(key(file.name, file.size));
    const exact = file.lastModified ? groups.get(key(file.name, file.size, file.lastModified)) : undefined;
    if (legacy) legacy.picked++;
    if (exact) exact.picked++;
    return { file, group: exact ?? legacy, matches: (exact?.count ?? 0) + (legacy?.count ?? 0) };
  });

  const now = Date.now();
  const uploads: LocalUpload[] = [];
  const existingBatches = new Set(store.getSnapshot().batches.map((batch) => batch.id));
  const batches = new Map<string, UploadBatch>();
  let ambiguous = 0;
  for (const { file, group, matches } of picked) {
    if (!group) continue;
    if (matches !== 1 || group.picked !== 1 || !available.has(group.transfer.id)) {
      ambiguous++;
      continue;
    }
    const { transfer } = group;
    const target: UploadTarget = { ...transfer.location, parentId: transfer.location.folders.at(-1)?.id ?? "" };
    const batch = transfer.batch || `r-${transfer.id}`;
    if (!existingBatches.has(batch))
      batches.set(batch, { id: batch, target, createdAt: Date.parse(transfer.createdAt) || now });
    uploads.push({
      key: `u${(store.counter += 1)}`,
      batch,
      file,
      name: transfer.name,
      directories: [],
      size: file.size,
      target,
      conflict: "ask",
      phase: "queued",
      transferred: transfer.transferredBytes,
      speed: 0,
      transferId: transfer.id,
      createdAt: Date.parse(transfer.createdAt) || now,
    });
  }
  if (uploads.length) {
    store.set({
      uploads: [...store.getSnapshot().uploads, ...uploads],
      batches: [...store.getSnapshot().batches, ...batches.values()],
    });
    store.schedule();
  }
  return { matched: uploads.length, ambiguous, unmatched: files.length - uploads.length - ambiguous };
}

import { APIError, client, watchSession } from "../api/client";
import { receipt } from "../api/receipt";
import { cancelTransfer, type Transfer } from "./api";
import {
  type Dismissal,
  hasFailedReceipt,
  type LocalUpload,
  type ServerCancelState,
  settledPhases,
  type TransferSnapshot,
  type TransferStore,
  type UploadBatch,
  type UploadPhase,
  type UploadTarget,
  unfinishedPhases,
  unknownOutcome,
} from "./store";

// What the transfer center does to transfers the NAS keeps: removing a
// record, clearing the history and canceling from the list. A lost answer is
// no proof either way, so each one stays unconfirmed until a read settles it.
// Only that window uses these, so they load with it and not with the desktop.

const transfer = (transferId: string) => ({ params: { path: { transferId } } });

const cancelServerTransfer = (transferId: string, signal: AbortSignal) =>
  receipt(client.POST("/api/v1/transfers/{transferId}/cancel", { ...transfer(transferId), signal }), 200);
const checkServerTransfer = (transferId: string, signal: AbortSignal) =>
  receipt(client.GET("/api/v1/transfers/{transferId}", { ...transfer(transferId), signal }), 200);
const clearFinishedTransfers = (signal?: AbortSignal) => receipt(client.DELETE("/api/v1/transfers", { signal }), 204);
const dismissTransfer = (transferId: string, signal: AbortSignal) =>
  receipt(client.DELETE("/api/v1/transfers/{transferId}", { ...transfer(transferId), signal }), 204);
const readDismissedTransfer = (transferId: string, signal: AbortSignal) =>
  receipt(
    client.GET("/api/v1/transfers/{transferId}", { ...transfer(transferId), signal }),
    200,
    (data) => data?.id === transferId,
  );
const gone = (error: unknown) => error instanceof APIError && error.status === 404 && error.code === "not_found";

function sameDismissedServer(captured: Transfer | undefined, current: Transfer) {
  return captured
    ? Boolean(
        captured.finishedAt && current.finishedAt === captured.finishedAt && current.createdAt === captured.createdAt,
      )
    : Boolean(current.finishedAt);
}

// A bulk delete is evaluated at the NAS when it arrives. It could erase a
// receipt even if the browser only asks to cancel *after* starting the delete.
export function historyClearBlock(snapshot: TransferSnapshot) {
  if (snapshot.serverCancels?.size) return "还有传输的取消结果未确认。确认后可以清除记录。";
  if (snapshot.uploads.some((item) => item.phase === "canceling"))
    return "还有上传的取消结果未确认。确认后可以清除记录。";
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
// A clear or a removal under way also holds the button, without a hint.
export const historyClearHeld = (snapshot: TransferSnapshot) =>
  snapshot.historyClear === "pending" || Boolean(snapshot.dismissals?.size || historyClearBlock(snapshot));

// A completed file upload may get its saved name after its local completion.
// This is the same clearable completion, not a retry or another destination.
function sameCompletedUpload(captured: LocalUpload, current: LocalUpload) {
  return (
    captured.phase === "completed" &&
    current.phase === "completed" &&
    !captured.target.destination &&
    !current.target.destination &&
    captured.transferId !== undefined &&
    captured.transferId === current.transferId &&
    captured.finishedAt !== undefined &&
    captured.finishedAt === current.finishedAt
  );
}

function setDismissal(store: TransferStore, attempt: Omit<Dismissal, "state">, state: Dismissal["state"]) {
  const current = { ...attempt, state };
  const next = new Map(store.getSnapshot().dismissals);
  next.set(current.id, current);
  store.set({ dismissals: next });
  return current;
}

async function settleDismissal(
  store: TransferStore,
  attempt: Dismissal,
  signal: AbortSignal,
  sameSession: ReturnType<typeof watchSession>,
  replacement?: Transfer,
  refresh = false,
) {
  if (signal.aborted || !sameSession() || store.getSnapshot().dismissals?.get(attempt.id) !== attempt) return;
  // Cancel and revert the older LIST, then apply the row receipt. Do not
  // start a LIST to resolve a row-only check or reset its unrelated error.
  await store.listClient?.cancelQueries();
  if (signal.aborted || store.getSnapshot().dismissals?.get(attempt.id) !== attempt) return;
  if (!sameSession()) {
    setDismissal(store, attempt, "unknown");
    return;
  }
  const { local, server, id } = attempt;
  const current = store.getSnapshot().server.find((item) => item.id === id);
  const same = !current || (server !== undefined && sameDismissedServer(server, current));
  const uploads = store
    .getSnapshot()
    .uploads.filter((item) => !(local && (item === local || sameCompletedUpload(local, item))));
  const records = same ? store.getSnapshot().server.filter((item) => item.id !== id) : store.getSnapshot().server;
  const next = new Map(store.getSnapshot().dismissals);
  next.delete(id);
  store.set({
    uploads,
    server: same && replacement ? [...records, replacement] : records,
    dismissals: next.size ? next : undefined,
  });
  store.pruneBatches();
  if (refresh) void store.list?.refetch();
}

export async function dismiss(store: TransferStore, key: string) {
  // A cancel whose result is still being checked keeps its row (#1307).
  if (store.getSnapshot().serverCancels?.has(key)) return;
  const local = store.getSnapshot().uploads.find((upload) => upload.key === key || upload.transferId === key);
  if (local?.phase === "canceling") return;
  const external = store.getSnapshot().external.find((item) => item.key === key);
  const id = local?.transferId ?? key;
  // A list read before the upload ended is not the record being removed.
  const server = store.getSnapshot().server.find((item) => item.id === id && item.finishedAt);
  if (external || (local && (!local.transferId || local.target.destination || unknownOutcome(local)))) {
    store.set({
      uploads: store.getSnapshot().uploads.filter((item) => item !== local),
      external: store.getSnapshot().external.filter((item) => item !== external),
    });
    store.pruneBatches();
    return;
  }
  if (
    (!local && !server) ||
    (local && !settledPhases.includes(local.phase)) ||
    store.getSnapshot().dismissals?.has(id) ||
    store.getSnapshot().historyClear === "pending"
  )
    return;
  const signal = store.following.signal;
  const sameSession = watchSession();
  const attempt = setDismissal(store, { local, server, id, name: local?.name ?? server?.name ?? "" }, "pending");
  try {
    await dismissTransfer(id, signal);
    if (!signal.aborted && store.getSnapshot().dismissals?.get(id) === attempt) {
      if (sameSession()) await settleDismissal(store, attempt, signal, sameSession, undefined, true);
      else setDismissal(store, attempt, "unknown");
    }
  } catch (error) {
    if (signal.aborted || store.getSnapshot().dismissals?.get(id) !== attempt) return;
    // Already removed, as from another browser: what was asked for.
    if (gone(error) && sameSession()) await settleDismissal(store, attempt, signal, sameSession, undefined, true);
    else setDismissal(store, attempt, "unknown");
  }
}

// checkDismissal reads whether a removal took effect. A record still there gets
// its row back, to be removed again by the person: it returns true then.
export async function checkDismissal(store: TransferStore, id: string) {
  const prior = store.getSnapshot().dismissals?.get(id);
  if (prior?.state !== "unknown") return;
  const signal = store.following.signal;
  const sameSession = watchSession();
  const attempt = setDismissal(store, prior, "checking");
  try {
    const current = await readDismissedTransfer(id, signal);
    if (!signal.aborted && sameSession() && store.getSnapshot().dismissals?.get(id) === attempt) {
      if (sameDismissedServer(attempt.server, current)) {
        const next = new Map(store.getSnapshot().dismissals);
        next.delete(id);
        store.set({ dismissals: next.size ? next : undefined });
        return true;
      }
      await settleDismissal(store, attempt, signal, sameSession, current);
    }
  } catch (error) {
    if (!signal.aborted && sameSession() && store.getSnapshot().dismissals?.get(id) === attempt && gone(error)) {
      await settleDismissal(store, attempt, signal, sameSession);
    }
  } finally {
    if (!signal.aborted && store.getSnapshot().dismissals?.get(id) === attempt) setDismissal(store, attempt, "unknown");
  }
}

export async function clearFinished(store: TransferStore) {
  // A finished NAS row may be the only receipt for an unconfirmed cancel.
  if (historyClearHeld(store.getSnapshot())) return;
  store.clearing = true;
  const session = store.following.signal;
  const finished = (phase: UploadPhase) => !unfinishedPhases.includes(phase) && phase !== "failed";
  const uploads = new Map(
    store
      .getSnapshot()
      .uploads.filter((upload) => finished(upload.phase))
      .map((upload) => [upload.key, upload]),
  );
  const external = new Set(
    store
      .getSnapshot()
      .external.filter(
        (upload) => upload.phase === "completed" || upload.phase === "failed" || upload.phase === "canceled",
      ),
  );
  store.set({ historyClear: "pending" });
  // A lost or malformed reply is not proof that the clear did not run.
  const confirmed = await clearFinishedTransfers(session).then(
    () => true,
    () => false,
  );
  if (session.aborted) return;
  if (confirmed) {
    store.set({
      uploads: store.getSnapshot().uploads.filter((upload) => {
        const captured = uploads.get(upload.key);
        return !captured || (captured !== upload && !sameCompletedUpload(captured, upload));
      }),
      external: store.getSnapshot().external.filter((upload) => !external.has(upload)),
    });
    store.pruneBatches();
  }
  store.clearing = false;
  store.schedule();
  // The server decides which transfers were finished when DELETE ran.
  // A fresh GET replaces even a list request started before the clear.
  const read = await store.list?.refetch();
  if (!session.aborted)
    store.set({ historyClear: confirmed ? (read?.isSuccess ? undefined : "confirmed_stale") : "unknown" });
}

export async function cancelServer(store: TransferStore, id: string) {
  if (store.clearing || store.getSnapshot().serverCancels?.has(id)) return;
  const entry = store.getSnapshot().server.find((item) => item.id === id && !item.finishedAt);
  if (entry) await settleServerCancel(store, entry, false);
}

export async function checkServerCancel(store: TransferStore, id: string) {
  if (store.getSnapshot().serverCancels?.get(id) !== "unknown") return;
  const entry = store.getSnapshot().server.find((item) => item.id === id);
  if (entry) await settleServerCancel(store, entry, true);
}

export function dismissHistoryClear(store: TransferStore) {
  store.set({ historyClear: undefined });
}

export function dismissServerCancelUnavailable(store: TransferStore) {
  store.set({ serverCancelUnavailable: undefined });
}

function setServerCancel(
  store: TransferStore,
  id: string,
  state?: ServerCancelState,
  change?: Partial<TransferSnapshot>,
) {
  const next = new Map(store.getSnapshot().serverCancels);
  if (state) next.set(id, state);
  else next.delete(id);
  store.set({ ...change, serverCancels: next });
}

async function settleServerCancel(store: TransferStore, entry: Transfer, check: boolean) {
  const { id } = entry;
  const { signal } = store.following;
  const ownsSession = watchSession();
  setServerCancel(store, id, check ? "checking" : "pending");
  const sameTransfer = (item: Transfer) =>
    item.id === id && item.direction === entry.direction && item.createdAt === entry.createdAt;
  let unavailable = false;
  const terminal = (item?: Transfer): item is Transfer =>
    Boolean(
      item &&
        sameTransfer(item) &&
        item.finishedAt &&
        Number.isFinite(Date.parse(item.finishedAt)) &&
        ["canceled", "completed", "failed"].includes(item.state),
    );
  let result: Transfer | undefined;
  try {
    result = await (check ? checkServerTransfer(id, signal) : cancelServerTransfer(id, signal));
  } catch (error) {
    // No matching visible record is not evidence that Cancel happened.
    unavailable = check && gone(error);
  }
  if (signal.aborted || !ownsSession()) return;
  if (unavailable) {
    // Retire an older list snapshot, without starting another read or write.
    await store.listClient?.cancelQueries();
    if (signal.aborted || !ownsSession() || store.getSnapshot().serverCancels?.get(id) !== "checking") return;
    setServerCancel(store, id, undefined, {
      server: store.getSnapshot().server.filter((item) => !sameTransfer(item)),
      serverCancelUnavailable: true,
    });
    return;
  }
  const current = store.getSnapshot().server.find((item) => item.id === id);
  if (current && !sameTransfer(current)) {
    setServerCancel(store, id);
  } else if (terminal(result)) {
    // Supersede a list request begun before the receipt, and never replace a
    // terminal record we have already observed with a conflicting reply.
    void store.refresh();
    if (!terminal(current)) store.merge(result);
    setServerCancel(store, id);
  } else {
    setServerCancel(store, id, "unknown");
  }
}

export function resumableUploads(snapshot: TransferSnapshot) {
  const owned = new Set(snapshot.uploads.map((upload) => upload.transferId));
  return snapshot.server.filter(
    (transfer) =>
      transfer.direction === "upload" &&
      (transfer.state === "paused" || transfer.state === "interrupted") &&
      !owned.has(transfer.id),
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

// abandon cancels uploads a closed page left behind.
export function abandon(store: TransferStore, transferIds: string[]) {
  for (const id of transferIds)
    void cancelTransfer(id)
      .then((transfer) => store.merge(transfer))
      .catch(() => undefined);
}

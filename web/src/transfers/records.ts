import { APIError, call, client, requireNoContent, watchSession } from "../api/client";
import type { Transfer } from "./api";
import {
  type Dismissal,
  hasFailedReceipt,
  type LocalUpload,
  type ServerCancelState,
  settledPhases,
  type TransferSnapshot,
  type TransferStore,
  type UploadPhase,
  unfinishedPhases,
  unknownOutcome,
} from "./store";

// What the transfer center does to transfers the NAS keeps: removing a
// record, clearing the history and canceling from the list. A lost answer is
// no proof either way, so each one stays unconfirmed until a read settles it.
// Only that window uses these, so they load with it and not with the desktop.

const transfer = (transferId: string) => ({ params: { path: { transferId } } });

const cancelServerTransfer = async (transferId: string, signal: AbortSignal) => {
  const pending = client.POST("/api/v1/transfers/{transferId}/cancel", { ...transfer(transferId), signal });
  const result = await call(pending);
  return (await pending).response.status === 200 ? result : undefined;
};
const checkServerTransfer = async (transferId: string, signal: AbortSignal) => {
  const pending = client.GET("/api/v1/transfers/{transferId}", { ...transfer(transferId), signal });
  const result = await call(pending);
  return (await pending).response.status === 200 ? result : undefined;
};
const clearFinishedTransfers = (signal?: AbortSignal) =>
  call(requireNoContent(client.DELETE("/api/v1/transfers", { signal })));

const dismissTransfer = (transferId: string, signal: AbortSignal) =>
  call(requireNoContent(client.DELETE("/api/v1/transfers/{transferId}", { ...transfer(transferId), signal })));

const readDismissedTransfer = (transferId: string, signal: AbortSignal) =>
  call(
    client.GET("/api/v1/transfers/{transferId}", { ...transfer(transferId), signal }).then((result) => {
      if (result.response.ok && (result.response.status !== 200 || result.data?.id !== transferId)) {
        throw new APIError(result.response.status, "malformed_response");
      }
      return result;
    }),
  );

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
  const server = store.getSnapshot().server.find((item) => item.id === id);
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
    (server && !server.finishedAt) ||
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
  } catch {
    if (!signal.aborted && store.getSnapshot().dismissals?.get(id) === attempt) setDismissal(store, attempt, "unknown");
  }
}

export async function checkDismissal(store: TransferStore, id: string) {
  const prior = store.getSnapshot().dismissals?.get(id);
  if (!prior || (prior.state !== "unknown" && prior.state !== "observed")) return;
  const signal = store.following.signal;
  const sameSession = watchSession();
  const attempt = setDismissal(store, prior, "checking");
  try {
    const current = await readDismissedTransfer(id, signal);
    if (!signal.aborted && sameSession() && store.getSnapshot().dismissals?.get(id) === attempt) {
      if (sameDismissedServer(attempt.server, current)) setDismissal(store, attempt, "observed");
      else await settleDismissal(store, attempt, signal, sameSession, current);
    }
  } catch (error) {
    if (
      !signal.aborted &&
      sameSession() &&
      store.getSnapshot().dismissals?.get(id) === attempt &&
      error instanceof APIError &&
      error.status === 404 &&
      error.code === "not_found"
    ) {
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
    unavailable = check && error instanceof APIError && error.status === 404 && error.code === "not_found";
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

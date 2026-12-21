import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { type DetailedError, Upload } from "tus-js-client";

import { APIError, csrfHeader, passWriteGate, sessionEnded, watchSession } from "../api/client";
import { today } from "../lib/time";
import {
  cancelServerTransfer,
  cancelTransfer,
  checkServerTransfer,
  clearFinishedTransfers,
  createDownload,
  dismissTransfer,
  getTransfer,
  listTransfers,
  pauseTransfer,
  readDismissedTransfer,
  removeTransfer,
  type Transfer,
  type TransferFailure,
  type TransferLocation,
  uploadEndpoint,
  uploadURL,
} from "./api";
import { RateMeter } from "./meter";

type UploadControl = "pause" | "resume" | "cancel";

export type ConflictPolicy = "ask" | "rename" | "replace";
export type ConflictChoice = "skip" | "rename" | "replace";
export type UploadPhase =
  | "queued"
  | "running"
  | "paused"
  | "waiting"
  | "conflict"
  | "canceling"
  | "completed"
  | "failed"
  | "canceled"
  | "skipped";
// A hold stops the whole queue until its cause clears: uploads wait instead
// of failing one by one.
export type Hold = "offline" | "session" | "volume" | "space";

export interface UploadTarget extends TransferLocation {
  parentId: string;
  // label names the target where its folders are not known, such as a media
  // center library ("影视中心 · 家庭影院 / 剧集").
  label?: string;
  // destination sends the files somewhere other than a file space.
  destination?: UploadDestination;
}

// UploadDestination is another tus endpoint than the file spaces', such as
// the photo library's (/api/v1/photos/uploads). Its uploads keep this queue's
// holds and retries, but the NAS's transfer list does not show them: the
// destination is asked what each became. metadata goes with every file,
// after its filename and lastModified.
export interface UploadDestination {
  endpoint: string;
  metadata: Record<string, string>;
}

export interface LocalUpload {
  key: string;
  batch: string;
  file: File;
  name: string;
  // Folders a folder upload creates below the target.
  directories: string[];
  size: number;
  target: UploadTarget;
  conflict: ConflictPolicy;
  phase: UploadPhase;
  cancelUnconfirmed?: "unknown" | "active";
  transferred: number;
  speed: number;
  transferId?: string;
  error?: TransferFailure;
  hold?: Hold;
  savedName?: string;
  replaced?: boolean;
  // restarted is set when the NAS lost the upload and it began again;
  // superseded holds the transfers it replaced, which belong to it.
  restarted?: boolean;
  superseded?: string[];
  // refused holds why a destination would not take a file it received (refuse);
  // a lasting refusal is one sending the file again cannot help.
  refused?: { text: string; lasting: boolean };
  createdAt: number;
  finishedAt?: number;
}

export interface UploadBatch {
  id: string;
  target: UploadTarget;
  createdAt: number;
  // choice answers every later name conflict of the batch.
  choice?: ConflictChoice;
}

// ExternalUpload is an upload another app runs and reports here: photos sent
// to the photo library, or videos the media center sends into a library.
export interface ExternalUpload {
  key: string;
  app: "photos" | "media";
  name: string;
  size: number;
  label: string;
  // batch groups the files one action added, as for this browser's uploads.
  batch?: string;
  progress: number;
  phase: "queued" | "running" | "completed" | "failed" | "canceled";
  error?: string;
  createdAt: number;
  finishedAt?: number;
}

// TransferRates are the account's speeds right now, in bytes per second,
// measured over all bytes moved rather than per file.
export interface TransferRates {
  upload: number;
  download: number;
  // batches holds the speed of each batch this browser uploads.
  batches: Record<string, number>;
}

export type ServerCancelState = "pending" | "unknown" | "checking";

export interface TransferSnapshot {
  uploads: LocalUpload[];
  batches: UploadBatch[];
  external: ExternalUpload[];
  server: Transfer[];
  holds: Hold[];
  rates: TransferRates;
  // loaded records an actual NAS response, not the observer's initial data.
  loaded: boolean;
  listError: boolean;
  serverCancels?: ReadonlyMap<string, ServerCancelState>;
  serverCancelUnavailable?: boolean;
  dismissals?: ReadonlyMap<string, Dismissal>;
  historyClear?: "pending" | "unknown" | "confirmed_stale";
}

interface Dismissal {
  id: string;
  name: string;
  local?: LocalUpload;
  server?: Transfer;
  state: "pending" | "unknown" | "checking" | "observed";
}

function sameDismissedServer(captured: Transfer | undefined, current: Transfer) {
  return captured
    ? Boolean(
        captured.finishedAt && current.finishedAt === captured.finishedAt && current.createdAt === captured.createdAt,
      )
    : Boolean(current.finishedAt);
}

const noRates: TransferRates = { upload: 0, download: 0, batches: {} };

export const parallelUploads = 3;
const chunkSize = 8 * 1024 * 1024;
const retryDelays = [0, 1000, 3000, 6000, 10000];
export const unfinishedPhases: readonly UploadPhase[] = [
  "queued",
  "running",
  "paused",
  "waiting",
  "conflict",
  "canceling",
];
const settledPhases: UploadPhase[] = ["completed", "failed", "canceled", "skipped"];

// Creation is the final write for an empty file; there is no chunk to pause.
export function sendingEmptyFile(upload: LocalUpload) {
  return upload.phase === "running" && !upload.target.destination && upload.size === 0 && !upload.transferId;
}

export function unknownOutcome(upload: LocalUpload) {
  return (
    upload.error?.code === "upload_creation_unconfirmed" ||
    upload.error?.code === "upload_cancellation_unknown" ||
    upload.error?.code === "upload_result_unknown" ||
    upload.error?.code === "upload_history_missing"
  );
}

export function hasFailedReceipt(upload: LocalUpload): boolean {
  return (
    upload.phase === "failed" &&
    Boolean(upload.transferId) &&
    !upload.target.destination &&
    (upload.finishedAt !== undefined || upload.error?.code === "upload_receipt_failed")
  );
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

export type FailureKind =
  | "network"
  | "file"
  | "session"
  | "denied"
  | "conflict"
  | "missing"
  | "lost"
  | "invalid"
  | "volume"
  | "space"
  | "toolarge"
  | "busy"
  | "canceled"
  | "server";
export interface ClassifiedFailure extends APIError {
  kind: FailureKind;
}

// classifyUploadError says what an upload failure means for the queue. The
// product API answers JSON errors; tusd's own protocol errors are text.
export function classifyUploadError(error: Error, upload?: LocalUpload): ClassifiedFailure {
  const detailed = error as Partial<DetailedError>;
  const classified = (kind: FailureKind, status: number, code: string, message: string): ClassifiedFailure =>
    Object.assign(new APIError(status, code, message), { kind });
  // The member did not allow the VNAS step that started it; a retry must not
  // outlast the step and go without asking.
  const cause = detailed.causingError;
  if (cause instanceof APIError && cause.code === "not_allowed_for_vnas")
    return classified("denied", cause.status, cause.code, cause.message);
  if (!detailed.originalRequest) return classified("file", 0, "file_unreadable", error.message);
  const response = detailed.originalResponse;
  const status = response?.getStatus() ?? 0;
  // Empty files can commit on POST before we learn their upload URL.
  const ordinary = upload && !upload.target.destination;
  if (
    ordinary &&
    upload.size === 0 &&
    detailed.originalRequest.getMethod() === "POST" &&
    (!status || status >= 500 || (status >= 200 && status < 300))
  )
    return classified("invalid", status, "upload_creation_unconfirmed", error.message);
  if (!response || status === 0) return classified("network", 0, "network_error", error.message);
  let code = "";
  let message = "";
  try {
    const body = JSON.parse(response.getBody() || "{}") as { error?: { code?: string; message?: string } };
    code = body.error?.code ?? "";
    message = body.error?.message ?? "";
  } catch {
    message = response.getBody();
  }
  const failure = (kind: FailureKind, fallback: string): ClassifiedFailure =>
    classified(kind, status, code || fallback, message);
  // Accept both the new initial-creation response and an older NAS's 423.
  if (
    (status === 422 || status === 423) &&
    detailed.originalRequest.getMethod() === "POST" &&
    code === "upload_receipt_pending"
  ) {
    return classified("invalid", status, "upload_creation_unconfirmed", message);
  }
  switch (status) {
    case 401:
      return failure("session", "authentication_required");
    case 403:
      return code === "csrf_failed" ? failure("session", code) : failure("denied", "forbidden");
    case 404:
      if (code === "not_found") return failure("missing", code);
      // Another browser can clear history after a successful final PATCH.
      // A missing receipt alone does not prove the bytes were lost.
      if (ordinary && response.getHeader?.("Upload-Receipt-State") !== "lost")
        return classified("invalid", status, "upload_history_missing", message);
      return failure("lost", "upload_lost");
    case 409:
      return code === "name_conflict"
        ? failure("conflict", code)
        : code === "folder_blocked"
          ? failure("invalid", code)
          : failure("server", "upload_offset");
    case 410:
      return failure("canceled", "canceled");
    case 423: {
      const terminal = response.getHeader?.("Upload-Receipt-State");
      if (terminal === "unknown") return classified("invalid", status, "upload_result_unknown", message);
      if (terminal === "failed") return classified("invalid", status, "upload_receipt_failed", message);
      if (terminal === "canceled") return classified("canceled", status, "canceled", message);
      return code === "volume_unavailable" ? failure("volume", code) : failure("busy", "upload_locked");
    }
    case 429:
      return failure("busy", "too_many_uploads");
    // Refused before any byte: this file alone does not fit.
    case 507:
      return detailed.originalRequest.getMethod() === "POST"
        ? classified("toolarge", status, "file_too_large", message)
        : failure("space", "insufficient_storage");
  }
  if (status >= 400 && status < 500) return failure("invalid", "validation_failed");
  return failure("server", "internal_error");
}

const retryable = (failure: ClassifiedFailure) =>
  failure.kind === "server" || failure.kind === "busy" || (failure.kind === "network" && navigator.onLine !== false);

type TransferList = {
  server: Transfer[];
  cancellations: { key: string; id: string }[];
};

// TransferStore runs this browser's uploads and follows every transfer of the
// signed-in account. It lives outside React, so uploads survive closing the
// transfer center or the file manager, and even an expired session: they
// wait and continue after the same account signs in again.
export class TransferStore {
  private snapshot: TransferSnapshot = {
    uploads: [],
    batches: [],
    external: [],
    server: [],
    holds: [],
    rates: noRates,
    loaded: false,
    listError: false,
  };
  private listeners = new Set<() => void>();
  private uploadedListeners = new Set<(target: UploadTarget) => void>();
  private running = new Map<string, Upload>();
  // Speeds count the bytes every transfer moved: this browser's uploads as
  // they are sent, and the NAS's other transfers by what each poll adds.
  private moved = { upload: 0, download: 0, batches: new Map<string, number>() };
  private meters = {
    upload: new RateMeter(),
    download: new RateMeter(),
    batches: new Map<string, RateMeter>(),
    items: new Map<string, RateMeter>(),
  };
  // sent is how far each upload of this browser had come; seen is what each
  // NAS transfer had moved at the previous poll, once the first poll ran.
  private sent = new Map<string, number>();
  private seen?: Map<string, number>;
  private rateTimer?: ReturnType<typeof setInterval>;
  private userID?: string;
  private counter = 0;
  private watchers = 0;
  private followUps = 0;
  // following aborts the follow-ups of the member who signs out (reset).
  private following = new AbortController();
  private serverCancelSession = watchSession();
  // redos hold what a retry does instead of sending again, for a file its
  // destination took whose follow-up failed (refuse).
  private redos = new Map<string, () => void>();
  private list?: QueryObserver<TransferList>;
  private listClient?: QueryClient;
  private lastListDay?: string;
  private emitTimer?: ReturnType<typeof setTimeout>;
  private holdTimers = new Map<Hold, ReturnType<typeof setInterval>>();
  private listening = false;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  // onUploaded tells a view that a file arrived in a folder, so it can reload.
  onUploaded(listener: (target: UploadTarget) => void) {
    this.uploadedListeners.add(listener);
    return () => {
      this.uploadedListeners.delete(listener);
    };
  }

  // attach starts following the signed-in account. Another account's
  // uploads are dropped; the same account's continue where they stopped.
  attach(userID: string) {
    if (this.userID && this.userID !== userID) this.reset();
    this.userID = userID;
    if (!this.serverCancelSession()) {
      this.serverCancelSession = watchSession();
      if (this.snapshot.serverCancels?.size || this.snapshot.serverCancelUnavailable)
        this.set({ serverCancels: undefined, serverCancelUnavailable: undefined });
    }
    this.listen();
    this.meters.upload.add(Date.now(), this.moved.upload);
    this.release("session");
    if (this.list) void this.refresh();
    else this.followTransfers(userID);
  }

  // reset stops everything, as when signing out.
  reset() {
    for (const upload of this.running.values()) void upload.abort(false);
    this.following.abort();
    this.following = new AbortController();
    this.serverCancelSession = watchSession();
    this.followUps = 0;
    this.redos.clear();
    this.running.clear();
    this.moved = { upload: 0, download: 0, batches: new Map() };
    this.meters = { upload: new RateMeter(), download: new RateMeter(), batches: new Map(), items: new Map() };
    this.sent.clear();
    this.seen = undefined;
    clearInterval(this.rateTimer);
    this.rateTimer = undefined;
    for (const timer of this.holdTimers.values()) clearInterval(timer);
    this.holdTimers.clear();
    this.stopList();
    this.lastListDay = undefined;
    this.userID = undefined;
    this.clearing = false;
    this.set({
      historyClear: undefined,
      dismissals: undefined,
      uploads: [],
      batches: [],
      external: [],
      server: [],
      holds: [],
      rates: noRates,
      loaded: false,
      listError: false,
      serverCancels: undefined,
      serverCancelUnavailable: undefined,
    });
  }

  // watch polls quickly while someone looks at the transfers.
  watch() {
    this.watchers += 1;
    void this.list?.refetch({ cancelRefetch: false });
    return () => {
      this.watchers = Math.max(0, this.watchers - 1);
      if (this.list && !this.watchers)
        this.list.setOptions({ ...this.list.options, refetchInterval: this.listInterval });
    };
  }

  // unfinished counts this browser's uploads that closing the page would
  // stop, and the work still to do in it after a file was sent (followUp).
  unfinished() {
    return (
      this.snapshot.uploads.filter((upload) => unfinishedPhases.includes(upload.phase)).length +
      this.snapshot.external.filter((upload) => upload.phase === "running").length +
      this.followUps
    );
  }

  // followUp counts work this page does once a file was sent, as adding a
  // photo to its album, among the uploads closing the page would stop. Its
  // signal aborts when the member signs out; the work then no longer counts.
  async followUp<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const following = this.following;
    this.followUps += 1;
    try {
      return await work(following.signal);
    } finally {
      if (following === this.following) this.followUps -= 1;
    }
  }

  // enqueue queues files as one batch; choice answers its name conflicts in
  // advance, for callers that never want to be asked.
  enqueue(
    files: Array<{ file: File; directories?: string[] }>,
    target: UploadTarget,
    options: { choice?: ConflictChoice } = {},
  ): string {
    const now = Date.now();
    const batch = `b-${now.toString(36)}-${((this.counter += 1)).toString(36)}`;
    const uploads = files.map(
      ({ file, directories = [] }): LocalUpload => ({
        key: `u${(this.counter += 1)}`,
        batch,
        file,
        name: file.name,
        directories,
        size: file.size,
        target,
        conflict: "ask",
        phase: "queued",
        transferred: 0,
        speed: 0,
        createdAt: now,
      }),
    );
    this.set({
      uploads: [...this.snapshot.uploads, ...uploads],
      batches: [...this.snapshot.batches, { id: batch, target, createdAt: now, choice: options.choice }],
    });
    this.schedule();
    return batch;
  }

  pause(key: string) {
    this.control("pause", (upload) => upload.key === key);
  }

  resume(key: string) {
    this.control("resume", (upload) => upload.key === key);
  }

  // refuse fails a sent file its destination would not take, as the photo
  // library refusing a video it cannot read. Sending it again starts over,
  // since the destination keeps nothing of it; a lasting refusal offers none.
  // With redo, the destination did take the file and only what followed
  // failed, as adding a photo to its album: the file stays sent, and a retry
  // runs redo instead of sending it again.
  refuse(key: string, error: TransferFailure, text: string, lasting: boolean, redo?: () => void) {
    const upload = this.find(key);
    if (upload?.phase !== "completed" || !upload.target.destination) return;
    if (redo) this.redos.set(key, redo);
    else this.redos.delete(key);
    this.update(key, {
      phase: "failed",
      error,
      refused: { text, lasting },
      transferId: undefined,
      ...(!redo && { transferred: 0 }),
      finishedAt: Date.now(),
    });
  }

  // A known terminal upload cannot resume. Starting it over requires an
  // explicit retry; the receipt alone does not say the destination is empty.
  retry(key: string) {
    const upload = this.find(key);
    if (!upload || unknownOutcome(upload)) return;
    if (upload.phase === "canceled" || hasFailedReceipt(upload)) {
      this.update(key, {
        phase: "queued",
        transferId: undefined,
        transferred: 0,
        error: undefined,
        finishedAt: undefined,
      });
      this.schedule();
    } else this.resume(key);
  }

  cancel(key: string) {
    this.control("cancel", (upload) => upload.key === key);
  }

  // A manual check reads the receipt without sending another cancellation.
  async checkCancellation(key: string, action: "check" | "cancel" = "check") {
    const upload = this.find(key);
    if (upload?.phase !== "canceling" || !upload.cancelUnconfirmed || !upload.transferId) return;
    if (action === "cancel" && upload.cancelUnconfirmed !== "active") return;
    this.update(key, { cancelUnconfirmed: undefined });
    await this.settleCancellation(upload, upload.transferId, action);
  }

  private async settleCancellation(upload: LocalUpload, id: string, action: "check" | "cancel") {
    let active = false;
    try {
      const transfer = await (action === "check" ? getTransfer(id) : cancelTransfer(id));
      active =
        transfer.id === id &&
        transfer.direction === "upload" &&
        ["paused", "running", "interrupted"].includes(transfer.state);
      if (this.confirmCancellation(upload.key, transfer)) {
        this.merge(transfer);
        return;
      }
    } catch (error) {
      // Only a deliberate lookup can establish that the NAS has no receipt.
      // A missing row proves neither cancellation nor success.
      if (action === "check" && error instanceof APIError && error.status === 404) {
        const current = this.find(upload.key);
        if (current?.phase === "canceling" && current.transferId === upload.transferId)
          this.update(upload.key, {
            phase: "failed",
            // Keep the ID so a stale list cannot surface a second, resumable row.
            cancelUnconfirmed: undefined,
            finishedAt: Date.now(),
            error: { code: "upload_cancellation_unknown", message: error.message },
          });
        return;
      }
    }
    const current = this.find(upload.key);
    if (current?.phase !== "canceling" || current.transferId !== id) return;
    this.update(upload.key, { cancelUnconfirmed: active ? "active" : "unknown" });
    this.poll(500);
  }

  private confirmCancellation(key: string, transfer: Transfer) {
    const upload = this.find(key);
    if (!upload || upload.target.destination || transfer.direction !== "upload" || upload.transferId !== transfer.id)
      return false;
    const phase = transfer.state;
    // Older servers can report cancellation while the final save is already
    // under way. A later completed receipt with a saved entry supersedes it.
    if (upload.phase !== "canceling" && !(upload.phase === "canceled" && phase === "completed")) return false;
    if (phase !== "completed" && phase !== "canceled" && phase !== "failed") return false;
    if (phase === "completed" && !transfer.entryId) return false;

    // A completed upload may have lost its last tus response before Cancel.
    // Publish the real destination once, not a second attempt to send the file.
    const completed = phase === "completed";
    const target = completed
      ? { ...upload.target, ...transfer.location, parentId: transfer.location.folders.at(-1)?.id ?? "" }
      : upload.target;
    if (completed) this.count(key, upload.batch, upload.size);
    this.meters.items.delete(key);
    this.update(key, {
      phase,
      target,
      transferred: completed ? upload.size : upload.transferred,
      savedName: transfer.savedName,
      replaced: transfer.replaced,
      error: transfer.error,
      cancelUnconfirmed: undefined,
      finishedAt: Date.parse(transfer.finishedAt ?? transfer.updatedAt) || Date.now(),
    });
    if (completed) for (const listener of this.uploadedListeners) listener(target);
    return true;
  }

  // settled resolves once an upload has completed, failed, been canceled or
  // skipped, or is gone; a retry makes it unsettled again.
  settled(key: string): Promise<LocalUpload | undefined> {
    return new Promise((resolve) => this.followPhase(key, "settled", resolve));
  }

  // reopened resolves true once a settled upload is sent again, as a retry
  // in the transfer center does, and false once it is gone.
  reopened(key: string): Promise<boolean> {
    return new Promise((resolve) => this.followPhase(key, "reopened", (upload) => resolve(Boolean(upload))));
  }

  // A photo batch can have a follower per file. State changes preserve row
  // order; check the key before reusing a position in case history shrank.
  private followPhase(key: string, when: "settled" | "reopened", done: (upload?: LocalUpload) => void) {
    let index = -1;
    const check = () => {
      const { uploads } = this.snapshot;
      if (uploads[index]?.key !== key) index = uploads.findIndex((upload) => upload.key === key);
      const upload = uploads[index];
      if (upload && settledPhases.includes(upload.phase) !== (when === "settled")) return false;
      done(upload);
      return true;
    };
    if (check()) return;
    const stop = this.subscribe(() => {
      if (check()) stop();
    });
  }

  pauseBatch(batch: string) {
    this.control("pause", (upload) => upload.batch === batch);
  }
  resumeBatch(batch: string) {
    this.control("resume", (upload) => upload.batch === batch);
  }
  cancelBatch(batch: string) {
    this.control("cancel", (upload) => upload.batch === batch);
  }
  pauseAll() {
    this.control("pause", () => true);
  }
  resumeAll() {
    this.control("resume", (upload) => upload.phase === "paused");
  }

  // Change every selected row before filling any slots. Starting a queued
  // file just to stop it in this same tick can still send it with tus.
  // Include the new starts in the same notification, not one per file.
  private controlling?: "changing" | "starting";
  private get changing() {
    return this.controlling === "changing";
  }
  private control(action: UploadControl, selected: (upload: LocalUpload) => boolean) {
    const after: (() => void)[] = [];
    let changed = false;
    let schedule = false;
    const uploads = this.snapshot.uploads.map((upload) => {
      if (!selected(upload)) return upload;
      const change = this.controlChange(upload, action, after);
      if (!change) return upload;
      changed = true;
      if (change.phase !== "completed") schedule = true;
      return { ...upload, ...change };
    });
    if (!changed) return;
    const outer = this.controlling;
    const signal = this.following.signal;
    this.controlling = "changing";
    try {
      this.set({ uploads });
      for (const effect of after) {
        if (signal.aborted) break;
        effect();
      }
      // A destination retry may itself enqueue work.
      if (!outer && (schedule || this.snapshot.uploads !== uploads)) {
        this.controlling = "starting";
        this.schedule();
      }
    } finally {
      this.controlling = outer;
      if (!outer) this.notify();
    }
  }

  // Single and bulk controls have the same eligibility and side effects.
  // Stop the current attempt now; send requests and run destination retries
  // only after the new phases are visible to their callbacks.
  private controlChange(
    upload: LocalUpload,
    action: UploadControl,
    after: (() => void)[],
  ): Partial<LocalUpload> | undefined {
    const { key, phase, transferId } = upload;
    if (action === "pause") {
      if (sendingEmptyFile(upload) || !["queued", "running", "waiting"].includes(phase)) return;
      this.stop(key);
      if (transferId && !upload.target.destination)
        after.push(() => void pauseTransfer(transferId).catch(() => undefined));
      return { phase: "paused", speed: 0, hold: undefined };
    }
    if (unknownOutcome(upload) || hasFailedReceipt(upload)) return;
    if (action === "resume") {
      if (upload.refused?.lasting || !["paused", "failed", "waiting"].includes(phase)) return;
      const redo = phase === "failed" ? this.redos.get(key) : undefined;
      if (redo) {
        this.redos.delete(key);
        after.push(redo);
        return { phase: "completed", error: undefined, refused: undefined, finishedAt: Date.now() };
      }
      return { phase: "queued", error: undefined, hold: undefined, refused: undefined };
    }
    if (phase === "canceling" || !(unfinishedPhases.includes(phase) || phase === "failed")) return;
    this.redos.delete(key);
    this.stop(key);
    if (sendingEmptyFile(upload)) {
      return {
        phase: "failed",
        speed: 0,
        error: { code: "upload_creation_unconfirmed", message: "creation interrupted" },
      };
    }
    const destination = upload.target.destination;
    if (transferId && destination) after.push(() => void terminate(uploadAddress(destination, transferId)));
    else if (transferId) after.push(() => void this.settleCancellation(upload, transferId, "cancel"));
    const waitForNAS = Boolean(transferId && !destination);
    return {
      phase: waitForNAS ? "canceling" : "canceled",
      cancelUnconfirmed: undefined,
      speed: 0,
      hold: undefined,
      finishedAt: waitForNAS ? undefined : Date.now(),
    };
  }

  // resolveConflicts answers the name conflicts of a batch; with remember
  // the answer also covers conflicts the batch meets later.
  resolveConflicts(batch: string, choice: ConflictChoice, remember: boolean) {
    if (remember)
      this.set({ batches: this.snapshot.batches.map((item) => (item.id === batch ? { ...item, choice } : item)) });
    for (const upload of this.batchUploads(batch)) if (upload.phase === "conflict") this.answer(upload, choice);
    this.schedule();
  }

  resolveConflict(key: string, choice: ConflictChoice) {
    const upload = this.find(key);
    if (upload?.phase === "conflict") this.answer(upload, choice);
    this.schedule();
  }

  // release lifts a hold so the waiting uploads try again.
  release(hold: Hold) {
    if (!this.snapshot.holds.includes(hold)) return;
    clearInterval(this.holdTimers.get(hold));
    this.holdTimers.delete(hold);
    this.set({
      holds: this.snapshot.holds.filter((item) => item !== hold),
      uploads: this.snapshot.uploads.map((upload) =>
        upload.phase === "waiting" && upload.hold === hold ? { ...upload, phase: "queued", hold: undefined } : upload,
      ),
    });
    this.schedule();
  }

  private setDismissal(attempt: Dismissal, state: Dismissal["state"]) {
    const current = { ...attempt, state };
    const next = new Map(this.snapshot.dismissals);
    next.set(current.id, current);
    this.set({ dismissals: next });
    return current;
  }

  private async settleDismissal(
    attempt: Dismissal,
    signal: AbortSignal,
    sameSession: ReturnType<typeof watchSession>,
    replacement?: Transfer,
    refresh = false,
  ) {
    if (signal.aborted || !sameSession() || this.snapshot.dismissals?.get(attempt.id) !== attempt) return;
    // Cancel and revert the older LIST, then apply the row receipt. Do not
    // start a LIST to resolve a row-only check or reset its unrelated error.
    await this.listClient?.cancelQueries({ queryKey: ["transfers", this.userID], exact: true });
    if (signal.aborted || this.snapshot.dismissals?.get(attempt.id) !== attempt) return;
    if (!sameSession()) {
      this.setDismissal(attempt, "unknown");
      return;
    }
    const { local, server, id } = attempt;
    const current = this.snapshot.server.find((item) => item.id === id);
    const same = !current || (server !== undefined && sameDismissedServer(server, current));
    const uploads = this.snapshot.uploads.filter(
      (item) => !(local && (item === local || sameCompletedUpload(local, item))),
    );
    const records = same ? this.snapshot.server.filter((item) => item.id !== id) : this.snapshot.server;
    const next = new Map(this.snapshot.dismissals);
    next.delete(id);
    this.set({
      uploads,
      server: same && replacement ? [...records, replacement] : records,
      dismissals: next.size ? next : undefined,
    });
    this.pruneBatches();
    if (refresh) void this.list?.refetch();
  }

  async dismiss(key: string) {
    // A cancel whose result is still being checked keeps its row (#1307).
    if (this.snapshot.serverCancels?.has(key)) return;
    const local = this.snapshot.uploads.find((upload) => upload.key === key || upload.transferId === key);
    if (local?.phase === "canceling") return;
    const external = this.snapshot.external.find((item) => item.key === key);
    const id = local?.transferId ?? key;
    const server = this.snapshot.server.find((item) => item.id === id);
    if (external || (local && (!local.transferId || local.target.destination || unknownOutcome(local)))) {
      this.set({
        uploads: this.snapshot.uploads.filter((item) => item !== local),
        external: this.snapshot.external.filter((item) => item !== external),
      });
      this.pruneBatches();
      return;
    }
    if (
      (!local && !server) ||
      (server && !server.finishedAt) ||
      (local && !settledPhases.includes(local.phase)) ||
      this.snapshot.dismissals?.has(id) ||
      this.snapshot.historyClear === "pending"
    )
      return;
    const signal = this.following.signal;
    const sameSession = watchSession();
    const attempt = this.setDismissal(
      { local, server, id, name: local?.name ?? server?.name ?? "", state: "pending" },
      "pending",
    );
    try {
      await dismissTransfer(id, signal);
      if (!signal.aborted && this.snapshot.dismissals?.get(id) === attempt) {
        if (sameSession()) await this.settleDismissal(attempt, signal, sameSession, undefined, true);
        else this.setDismissal(attempt, "unknown");
      }
    } catch {
      if (!signal.aborted && this.snapshot.dismissals?.get(id) === attempt) this.setDismissal(attempt, "unknown");
    }
  }

  async checkDismissal(id: string) {
    const prior = this.snapshot.dismissals?.get(id);
    if (!prior || (prior.state !== "unknown" && prior.state !== "observed")) return;
    const signal = this.following.signal;
    const sameSession = watchSession();
    const attempt = this.setDismissal(prior, "checking");
    try {
      const current = await readDismissedTransfer(id, signal);
      if (!signal.aborted && sameSession() && this.snapshot.dismissals?.get(id) === attempt) {
        if (sameDismissedServer(attempt.server, current)) this.setDismissal(attempt, "observed");
        else await this.settleDismissal(attempt, signal, sameSession, current);
      }
    } catch (error) {
      if (
        !signal.aborted &&
        sameSession() &&
        this.snapshot.dismissals?.get(id) === attempt &&
        error instanceof APIError &&
        error.status === 404 &&
        error.code === "not_found"
      ) {
        await this.settleDismissal(attempt, signal, sameSession);
      }
    } finally {
      if (!signal.aborted && this.snapshot.dismissals?.get(id) === attempt) this.setDismissal(attempt, "unknown");
    }
  }

  private clearing = false;

  async clearFinished() {
    // A finished NAS row may be the only receipt for an unconfirmed cancel.
    if (this.snapshot.historyClear === "pending" || this.snapshot.dismissals?.size || historyClearBlock(this.snapshot))
      return;
    this.clearing = true;
    const session = this.following.signal;
    const finished = (phase: UploadPhase) => !unfinishedPhases.includes(phase) && phase !== "failed";
    const uploads = new Map(
      this.snapshot.uploads.filter((upload) => finished(upload.phase)).map((upload) => [upload.key, upload]),
    );
    const external = new Set(
      this.snapshot.external.filter(
        (upload) => upload.phase === "completed" || upload.phase === "failed" || upload.phase === "canceled",
      ),
    );
    this.set({ historyClear: "pending" });
    let confirmed = false;
    try {
      try {
        await clearFinishedTransfers(session);
        confirmed = true;
      } catch {
        // A lost or malformed reply is not proof that the clear did not run.
      }
      if (session.aborted) return;
      if (confirmed) {
        this.set({
          uploads: this.snapshot.uploads.filter((upload) => {
            const captured = uploads.get(upload.key);
            return !captured || (captured !== upload && !sameCompletedUpload(captured, upload));
          }),
          external: this.snapshot.external.filter((upload) => !external.has(upload)),
        });
        this.pruneBatches();
      }
      this.clearing = false;
      this.schedule();
      // The server decides which transfers were finished when DELETE ran.
      // A fresh GET replaces even a list request started before the clear.
      const read = await this.list?.refetch();
      if (!session.aborted) {
        this.set({ historyClear: confirmed ? (read?.isSuccess ? undefined : "confirmed_stale") : "unknown" });
      }
    } finally {
      if (!session.aborted && this.clearing) {
        this.clearing = false;
        this.schedule();
      }
    }
  }

  // reattach resumes uploads a closed or reloaded page left on the NAS: the
  // browser may only read files the user picks again, so the picked files are
  // matched by name, size and modification time.
  reattach(files: File[], offered?: Transfer[]) {
    const current = resumableUploads(this.snapshot);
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
    const existingBatches = new Set(this.snapshot.batches.map((batch) => batch.id));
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
        key: `u${(this.counter += 1)}`,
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
      this.set({
        uploads: [...this.snapshot.uploads, ...uploads],
        batches: [...this.snapshot.batches, ...batches.values()],
      });
      this.schedule();
    }
    return { matched: uploads.length, ambiguous, unmatched: files.length - uploads.length - ambiguous };
  }

  // abandon cancels uploads a closed page left behind.
  abandon(transferIds: string[]) {
    for (const id of transferIds)
      void cancelTransfer(id)
        .then((transfer) => this.merge(transfer))
        .catch(() => undefined);
  }

  // download asks the NAS to prepare a download and lets the browser fetch
  // it; the NAS counts what it sends, so progress shows here.
  async download(entryIds: string[]) {
    const following = this.following.signal;
    const stillSignedIn = watchSession();
    const active = () => !following.aborted && stillSignedIn();
    try {
      const transfer = await createDownload(entryIds);
      if (!active()) return;
      this.merge(transfer);
      fetchDownload(transfer);
      this.poll(500);
      return transfer;
    } catch (error) {
      if (active()) throw error;
    }
  }

  // retryDownload fetches an interrupted or failed download again; a single
  // file resumes in the browser where its connection dropped.
  retryDownload(transfer: Transfer) {
    this.merge({ ...transfer, state: "pending", error: undefined });
    fetchDownload(transfer);
    this.poll(500);
  }

  async cancelServer(id: string) {
    if (this.clearing || this.snapshot.serverCancels?.has(id)) return;
    const entry = this.snapshot.server.find((item) => item.id === id && !item.finishedAt);
    if (entry) await this.settleServerCancel(entry, false);
  }

  async checkServerCancel(id: string) {
    if (this.snapshot.serverCancels?.get(id) !== "unknown") return;
    const entry = this.snapshot.server.find((item) => item.id === id);
    if (entry) await this.settleServerCancel(entry, true);
  }

  dismissServerCancelUnavailable() {
    this.set({ serverCancelUnavailable: undefined });
  }

  private setServerCancel(id: string, state?: ServerCancelState, change?: Partial<TransferSnapshot>) {
    const next = new Map(this.snapshot.serverCancels);
    if (state) next.set(id, state);
    else next.delete(id);
    this.set({ ...change, serverCancels: next });
  }

  private async settleServerCancel(entry: Transfer, check: boolean) {
    const { id } = entry;
    const { signal } = this.following;
    const ownsSession = watchSession();
    this.setServerCancel(id, check ? "checking" : "pending");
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
      await this.listClient?.cancelQueries({ queryKey: ["transfers", this.userID], exact: true });
      if (signal.aborted || !ownsSession() || this.snapshot.serverCancels?.get(id) !== "checking") return;
      this.setServerCancel(id, undefined, {
        server: this.snapshot.server.filter((item) => !sameTransfer(item)),
        serverCancelUnavailable: true,
      });
      return;
    }
    const current = this.snapshot.server.find((item) => item.id === id);
    if (current && !sameTransfer(current)) {
      this.setServerCancel(id);
    } else if (terminal(result)) {
      // Supersede a list request begun before the receipt, and never replace a
      // terminal record we have already observed with a conflicting reply.
      void this.refresh();
      if (!terminal(current)) this.merge(result);
      this.setServerCancel(id);
    } else {
      this.setServerCancel(id, "unknown");
    }
  }

  // trackExternal shows another app's upload here and returns how to report it.
  // An app that keeps its own queue reports each file as soon as it is
  // added (queued), so the transfer center lists the whole queue at once.
  trackExternal(
    upload: Pick<ExternalUpload, "key" | "app" | "name" | "size" | "label" | "batch">,
    options: { queued?: boolean } = {},
  ) {
    const entry: ExternalUpload = {
      ...upload,
      progress: 0,
      phase: options.queued ? "queued" : "running",
      createdAt: Date.now(),
    };
    this.set({ external: [...this.snapshot.external.filter((item) => item.key !== upload.key), entry] });
    const change = (value: Partial<ExternalUpload>, immediate = true) =>
      this.set(
        { external: this.snapshot.external.map((item) => (item.key === upload.key ? { ...item, ...value } : item)) },
        immediate,
      );
    this.sent.set(upload.key, 0);
    return {
      start: () => {
        this.sent.set(upload.key, 0);
        change({ phase: "running", progress: 0, error: undefined, finishedAt: undefined });
      },
      progress: (fraction: number) => {
        this.count(upload.key, upload.batch, Math.round(fraction * upload.size));
        change({ progress: fraction }, false);
      },
      done: () => {
        this.count(upload.key, upload.batch, upload.size);
        change({ phase: "completed", progress: 1, finishedAt: Date.now() });
      },
      fail: (error: string) => change({ phase: "failed", error, finishedAt: Date.now() }),
      cancel: (reason?: string) => change({ phase: "canceled", error: reason, finishedAt: Date.now() }),
    };
  }

  async refresh() {
    await this.list?.refetch();
  }

  async retryList() {
    // A manual read can share a poll already in flight. Keep refresh()
    // separate: after a write it has to supersede the old read.
    await this.list?.refetch({ cancelRefetch: false });
  }

  // The observer belongs to a sign-in, not to the window. Destroying it
  // detaches the listener and aborts the read before another account starts.
  private followTransfers(userID: string) {
    this.listClient = new QueryClient();
    this.list = new QueryObserver<TransferList>(this.listClient, {
      queryKey: ["transfers", userID],
      // Refetch after DELETE must supersede even the first GET. Without
      // initial data Query would join that older request. Only a successful
      // list response marks the store loaded.
      initialData: { server: [], cancellations: [] },
      queryFn: async ({ signal }) => {
        // A read already in flight when Cancel was clicked is not its answer.
        const cancellations = this.snapshot.uploads.flatMap((upload) =>
          upload.transferId &&
          !upload.target.destination &&
          (upload.phase === "canceling" || upload.phase === "canceled")
            ? [{ key: upload.key, id: upload.transferId }]
            : [],
        );
        return { server: await listTransfers(signal), cancellations };
      },
      retry: false,
      gcTime: 0,
      networkMode: "always",
      // The desktop still needs upload receipts when the tab is hidden.
      refetchIntervalInBackground: true,
      refetchInterval: this.listInterval,
    });
    this.list.subscribe(({ isFetching, isFetched, isError, data }) => {
      if (isFetching || !isFetched) return;
      if (isError || !data) {
        if (!this.snapshot.listError) this.set({ listError: true });
        return;
      }
      let { server } = data;
      const { cancellations } = data;
      if (this.snapshot.serverCancels?.size) {
        const observed = new Map(server.map((item) => [item.id, item]));
        for (const item of this.snapshot.server) {
          if (!this.snapshot.serverCancels.has(item.id)) continue;
          const next = observed.get(item.id);
          if (!next || (item.finishedAt && !next.finishedAt)) observed.set(item.id, item);
        }
        server = [...observed.values()];
      }
      this.countServer(server);
      // Query shares unchanged records. Regroup them at local midnight.
      const day = today();
      const reconciled = this.snapshot.historyClear === "confirmed_stale";
      if (
        server !== this.snapshot.server ||
        day !== this.lastListDay ||
        !this.snapshot.loaded ||
        this.snapshot.listError ||
        reconciled
      )
        this.set({ server, loaded: true, listError: false, ...(reconciled && { historyClear: undefined }) });
      this.lastListDay = day;
      this.measure();
      if (cancellations.length) {
        const byId = new Map(server.map((transfer) => [transfer.id, transfer]));
        for (const { key, id } of cancellations) {
          const transfer = byId.get(id);
          if (transfer) this.confirmCancellation(key, transfer);
        }
      }
    });
  }

  private stopList() {
    this.list?.destroy();
    this.list = undefined;
    this.listClient = undefined;
  }

  private listInterval = () => {
    const serverActive = this.snapshot.server.some(
      (transfer) => transfer.state === "pending" || transfer.state === "running",
    );
    const localActive = this.snapshot.uploads.some((upload) => upload.phase === "running");
    return this.watchers > 0 || serverActive ? 1500 : localActive ? 4000 : 30000;
  };

  // Shorten only the next interval after a local change. The observer
  // resumes its usual cadence as soon as the query advances.
  private poll(delay: number) {
    const list = this.list;
    if (!list) return;
    const { dataUpdateCount, errorUpdateCount } = list.getCurrentQuery().state;
    list.setOptions({
      ...list.options,
      refetchInterval: ({ state }) =>
        state.dataUpdateCount === dataUpdateCount && state.errorUpdateCount === errorUpdateCount
          ? delay
          : this.listInterval(),
    });
  }

  private schedule() {
    if (this.changing || this.snapshot.holds.length || !this.userID) return;
    const active = this.snapshot.uploads.filter((upload) => upload.phase === "running").length;
    const ready = this.snapshot.uploads
      .filter((upload) => upload.phase === "queued" && (!this.clearing || upload.target.destination))
      .slice(0, Math.max(0, parallelUploads - active));
    for (const upload of ready) this.start(upload);
  }

  private start(task: LocalUpload) {
    this.update(task.key, { phase: "running", error: undefined, hold: undefined });
    // A resumed upload counts only the bytes it sends from now on.
    this.sent.set(task.key, task.transferred);
    this.meters.items.set(task.key, new RateMeter());
    // A known upload resumes without an endpoint, so that tus-js-client
    // reports a lost upload instead of quietly starting a second one.
    const resuming = Boolean(task.transferId);
    const destination = task.target.destination;
    const upload: Upload = new Upload(task.file, {
      endpoint: resuming ? null : (destination?.endpoint ?? uploadEndpoint),
      uploadUrl: !resuming
        ? null
        : destination
          ? uploadAddress(destination, task.transferId!)
          : uploadURL(task.transferId!),
      chunkSize,
      retryDelays,
      storeFingerprintForResuming: false,
      metadata: destination
        ? { filename: task.name, lastModified: String(task.file.lastModified || 0), ...destination.metadata }
        : {
            filename: task.name,
            spaceId: task.target.spaceId,
            parentId: task.target.parentId,
            relativePath: task.directories.join("/"),
            conflict: task.conflict,
            lastModified: String(task.file.lastModified || 0),
            batch: task.batch,
          },
      // The token can change when the same account signs in again. Creating
      // the upload is the write a VNAS step may have to ask the member about
      // (a conflict answered with 替换); its parts follow from it.
      onBeforeRequest: async (request) => {
        if (!current()) throw new Error("Upload stopped");
        for (const [name, value] of Object.entries(csrfHeader(request.getMethod()))) request.setHeader(name, value);
        if (request.getMethod() === "POST") {
          await passWriteGate("POST", request.getURL());
          if (!current()) throw new Error("Upload stopped");
        }
      },
      onUploadUrlAvailable: () => {
        if (!current()) return;
        const id = upload.url ? decodeURIComponent(upload.url.slice(upload.url.lastIndexOf("/") + 1)) : "";
        // tus-js-client falls back to POST inside its HEAD handler when
        // endpoint is set. Once created, only this URL may be retried.
        if (upload.url && !destination) {
          upload.options.uploadUrl = upload.url;
          upload.options.endpoint = null;
        }
        if (id && id !== this.find(task.key)?.transferId) this.update(task.key, { transferId: id });
      },
      onProgress: (sent) => {
        if (current()) this.progress(task.key, sent);
      },
      onShouldRetry: (error) => current() && retryable(classifyUploadError(error, task)),
      onError: (error) => {
        if (current()) this.failed(task.key, error);
      },
      onSuccess: () => {
        if (current()) this.succeeded(task.key);
      },
    });
    // A quick stop and resume reuses the key, not the tus attempt. The old
    // instance may still be preparing its file or waiting at the write gate.
    const current = () => this.running.get(task.key) === upload;
    this.running.set(task.key, upload);
    upload.start();
  }

  private progress(key: string, sent: number) {
    const current = this.find(key);
    if (!current || current.phase !== "running") return;
    this.count(key, current.batch, sent);
    const meter = this.meters.items.get(key);
    meter?.add(Date.now(), sent);
    this.update(key, { transferred: sent, speed: meter?.rate(Date.now()) ?? 0 }, false);
  }

  // count adds what an upload of this browser sent since it last reported.
  private count(key: string, batch: string | undefined, sent: number) {
    const delta = sent - (this.sent.get(key) ?? sent);
    this.sent.set(key, sent);
    if (delta <= 0) return;
    const now = Date.now();
    this.moved.upload += delta;
    this.meters.upload.add(now, this.moved.upload);
    if (batch) {
      const meter = this.batchMeter(batch, now - 1);
      const total = (this.moved.batches.get(batch) ?? 0) + delta;
      this.moved.batches.set(batch, total);
      meter.add(now, total);
    }
    this.measure(false);
  }

  // batchMeter returns a batch's meter, starting it from what the batch has
  // moved so far, so its first bytes count too.
  private batchMeter(batch: string, now: number) {
    let meter = this.meters.batches.get(batch);
    if (!meter) {
      meter = new RateMeter();
      meter.add(now, this.moved.batches.get(batch) ?? 0);
      this.meters.batches.set(batch, meter);
    }
    return meter;
  }

  // countServer adds what the NAS's other transfers moved since the previous
  // poll: downloads, and uploads another browser sends. The first poll only
  // notes where each transfer stood.
  private countServer(server: Transfer[]) {
    const owned = new Set(this.snapshot.uploads.flatMap((upload) => [upload.transferId, ...(upload.superseded ?? [])]));
    const now = Date.now();
    const first = !this.seen;
    const seen = new Map<string, number>();
    for (const transfer of server) {
      seen.set(transfer.id, transfer.transferredBytes);
      if (first || owned.has(transfer.id)) continue;
      const before = this.seen!.get(transfer.id);
      // A transfer that started again counts from its new beginning.
      const delta =
        before === undefined || transfer.transferredBytes < before
          ? transfer.transferredBytes
          : transfer.transferredBytes - before;
      if (delta > 0) this.moved[transfer.direction] += delta;
    }
    this.seen = seen;
    this.meters.upload.add(now, this.moved.upload);
    this.meters.download.add(now, this.moved.download);
  }

  // tick samples the meters of whatever still runs each second. A file
  // waiting for the NAS to take a part then counts as moving slowly, not as
  // a pause after which its next part would show as a burst of speed.
  private tick() {
    const now = Date.now();
    const running = [...this.snapshot.uploads, ...this.snapshot.external].filter(
      (upload) => upload.phase === "running",
    );
    if (running.length) this.meters.upload.add(now, this.moved.upload);
    for (const upload of this.snapshot.uploads)
      if (upload.phase === "running") this.meters.items.get(upload.key)?.add(now, upload.transferred);
    const batches = new Set(running.map((upload) => upload.batch));
    for (const [batch, meter] of this.meters.batches)
      if (batches.has(batch)) meter.add(now, this.moved.batches.get(batch) ?? 0);
    this.measure();
  }

  // measure publishes the speeds and keeps them fresh while bytes move, so a
  // stall shows as a falling speed rather than the last value.
  private measure(immediate = true) {
    const now = Date.now();
    const batches: Record<string, number> = {};
    const runningBatches = new Set(
      [...this.snapshot.uploads, ...this.snapshot.external]
        .filter((upload) => upload.phase === "running")
        .map((upload) => upload.batch),
    );
    for (const [batch, meter] of this.meters.batches) {
      const rate = meter.rate(now);
      if (rate > 0) batches[batch] = rate;
      else if (!runningBatches.has(batch)) this.meters.batches.delete(batch);
    }
    const rates: TransferRates = {
      upload: this.meters.upload.rate(now),
      download: this.meters.download.rate(now),
      batches,
    };
    const uploads = this.snapshot.uploads.map((upload) => {
      if (upload.phase !== "running") return upload;
      const speed = this.meters.items.get(upload.key)?.rate(now) ?? 0;
      return speed === upload.speed ? upload : { ...upload, speed };
    });
    const moving = rates.upload > 0 || rates.download > 0 || this.running.size > 0 || runningBatches.size > 0;
    const previous = this.snapshot.rates;
    const changed =
      Math.round(previous.upload) !== Math.round(rates.upload) ||
      Math.round(previous.download) !== Math.round(rates.download) ||
      Object.keys(previous.batches).length !== Object.keys(batches).length ||
      Object.entries(batches).some(([batch, rate]) => Math.round(previous.batches[batch] ?? 0) !== Math.round(rate)) ||
      uploads.some((upload, index) => upload !== this.snapshot.uploads[index]);
    if (changed) this.set({ rates, uploads }, immediate);
    if (moving && !this.rateTimer) this.rateTimer = setInterval(() => this.tick(), 1000);
    if (!moving && this.rateTimer) {
      clearInterval(this.rateTimer);
      this.rateTimer = undefined;
    }
  }

  private succeeded(key: string) {
    this.running.delete(key);
    const upload = this.find(key);
    if (!upload) return;
    if (!upload.target.destination && upload.transferId && upload.phase !== "running") return;
    // The last part may finish without a progress report.
    this.count(key, upload.batch, upload.size);
    this.meters.items.delete(key);
    this.update(key, { phase: "completed", transferred: upload.size, speed: 0, finishedAt: Date.now() });
    for (const listener of this.uploadedListeners) listener(upload.target);
    if (upload.transferId && !upload.target.destination) {
      void getTransfer(upload.transferId)
        .then((transfer) => this.update(key, { savedName: transfer.savedName, replaced: transfer.replaced }))
        .catch(() => undefined);
    }
    this.schedule();
    this.poll(1000);
  }

  private failed(key: string, error: Error) {
    this.running.delete(key);
    const upload = this.find(key);
    // A paused or canceled upload stopped on purpose.
    if (!upload || upload.phase !== "running") return;
    const failure = classifyUploadError(error, upload);
    const reason: TransferFailure = { code: failure.code, message: failure.message };
    switch (failure.kind) {
      case "network":
        this.hold("offline", key);
        break;
      case "session":
        this.hold("session", key);
        sessionEnded();
        break;
      case "volume":
        this.hold("volume", key);
        break;
      case "space":
        this.hold("space", key);
        break;
      case "conflict":
        this.answer(upload, this.batch(upload.batch)?.choice);
        break;
      case "lost":
        // The NAS restarted or forgot the upload: start it again from the
        // beginning, once.
        if (!upload.restarted) {
          const superseded = upload.transferId ? [...(upload.superseded ?? []), upload.transferId] : upload.superseded;
          this.update(key, { phase: "queued", transferId: undefined, transferred: 0, restarted: true, superseded });
          // The NAS's record of the lost upload would only repeat this one.
          if (upload.transferId && !upload.target.destination)
            void removeTransfer(upload.transferId).catch(() => undefined);
        } else this.update(key, { phase: "failed", error: { code: "upload_lost", message: reason.message }, speed: 0 });
        break;
      case "missing":
        // The target folder is gone for every upload still bound for it.
        this.set({
          uploads: this.snapshot.uploads.map((item) =>
            item.key === key ||
            (item.phase === "queued" && sameTarget(item.target, upload.target) && item.directories.length === 0)
              ? { ...item, phase: "failed", error: { code: "not_found", message: reason.message }, speed: 0 }
              : item,
          ),
        });
        break;
      case "canceled":
        this.update(key, { phase: "canceled", speed: 0, finishedAt: Date.now() });
        break;
      case "busy":
        this.update(key, { phase: "queued", speed: 0 });
        setTimeout(() => this.schedule(), 5000);
        return;
      default:
        this.update(key, {
          phase: "failed",
          error: reason,
          speed: 0,
          finishedAt: reason.code === "upload_history_missing" ? Date.now() : undefined,
        });
    }
    this.schedule();
  }

  // hold pauses the queue for a cause every upload shares and retries when
  // it may have cleared; only a new sign-in clears an expired session.
  private hold(hold: Hold, key: string) {
    const holds = this.snapshot.holds.includes(hold) ? this.snapshot.holds : [...this.snapshot.holds, hold];
    this.set({
      holds,
      uploads: this.snapshot.uploads.map((upload) => {
        if (upload.key !== key) {
          if (upload.phase !== "running" || sendingEmptyFile(upload)) return upload;
          this.stop(upload.key);
        }
        return { ...upload, phase: "waiting", hold, speed: 0 };
      }),
    });
    if (hold === "session") return this.stopList();
    if (this.holdTimers.has(hold)) return;
    const every = { offline: 5000, volume: 30000, space: 60000 }[hold];
    this.holdTimers.set(
      hold,
      setInterval(() => void this.probe(hold), every),
    );
  }

  private async probe(hold: Hold) {
    if (hold !== "offline") {
      this.release(hold);
      return;
    }
    try {
      const response = await fetch("/api/v1/session", {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (response.status === 401) {
        this.release("offline");
        this.hold("session", "");
        sessionEnded();
        return;
      }
      this.release("offline");
    } catch {
      // Still unreachable.
    }
  }

  private answer(upload: LocalUpload, choice?: ConflictChoice) {
    if (!choice) this.update(upload.key, { phase: "conflict", speed: 0 });
    else if (choice === "skip") this.update(upload.key, { phase: "skipped", speed: 0, finishedAt: Date.now() });
    else this.update(upload.key, { phase: "queued", conflict: choice, transferId: undefined, transferred: 0 });
  }

  private stop(key: string) {
    const upload = this.running.get(key);
    this.running.delete(key);
    if (upload) void upload.abort(false);
  }

  private listen() {
    if (this.listening || typeof window === "undefined") return;
    this.listening = true;
    window.addEventListener("online", () => this.release("offline"));
    // Closing or reloading the page stops this browser's uploads.
    window.addEventListener("beforeunload", (event) => {
      if (this.unfinished() > 0) {
        event.preventDefault();
        event.returnValue = "";
      }
    });
  }

  private merge(transfer: Transfer) {
    const exists = this.snapshot.server.some((item) => item.id === transfer.id);
    this.set({
      server: exists
        ? this.snapshot.server.map((item) => (item.id === transfer.id ? transfer : item))
        : [transfer, ...this.snapshot.server],
    });
  }

  private pruneBatches() {
    const used = new Set(this.snapshot.uploads.map((upload) => upload.batch));
    this.set({ batches: this.snapshot.batches.filter((batch) => used.has(batch.id)) });
  }

  private find(key: string) {
    return this.snapshot.uploads.find((upload) => upload.key === key);
  }
  private batch(id: string) {
    return this.snapshot.batches.find((batch) => batch.id === id);
  }
  private batchUploads(batch: string) {
    return this.snapshot.uploads.filter((upload) => upload.batch === batch);
  }

  private update(key: string, change: Partial<LocalUpload>, immediate = true) {
    this.set(
      { uploads: this.snapshot.uploads.map((upload) => (upload.key === key ? { ...upload, ...change } : upload)) },
      immediate,
    );
  }

  // set replaces the snapshot; progress is announced at most every 150 ms.
  private set(change: Partial<TransferSnapshot>, immediate = true) {
    this.snapshot = { ...this.snapshot, ...change };
    if (this.controlling) return;
    this.notify(immediate);
  }

  private notify(immediate = true) {
    if (immediate) {
      clearTimeout(this.emitTimer);
      this.emitTimer = undefined;
      for (const listener of this.listeners) listener();
    } else if (!this.emitTimer) {
      this.emitTimer = setTimeout(() => {
        this.emitTimer = undefined;
        for (const listener of this.listeners) listener();
      }, 150);
    }
  }
}

function sameTarget(left: UploadTarget, right: UploadTarget) {
  return (
    left.spaceId === right.spaceId &&
    left.parentId === right.parentId &&
    left.destination?.endpoint === right.destination?.endpoint &&
    sameMetadata(left.destination?.metadata, right.destination?.metadata)
  );
}

// Destinations tell their targets apart by metadata, such as the photo
// library and the virtual directory.
function sameMetadata(left: Record<string, string> = {}, right: Record<string, string> = {}) {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) => left[key] === right[key]);
}

const uploadAddress = (destination: UploadDestination, id: string) =>
  `${destination.endpoint}/${encodeURIComponent(id)}`;

// terminate cancels an upload at another destination by tus termination;
// one that cannot be reached expires there on its own.
async function terminate(url: string) {
  try {
    await fetch(url, {
      method: "DELETE",
      credentials: "same-origin",
      headers: { "Tus-Resumable": "1.0.0", ...csrfHeader("DELETE") },
    });
  } catch {
    // Unreachable: the destination drops it later.
  }
}

// fetchDownload lets the browser save a download as it saves any file.
function fetchDownload(transfer: Transfer) {
  if (!transfer.contentUrl) return;
  const link = document.createElement("a");
  link.href = transfer.contentUrl;
  link.download = transfer.name;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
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

export const transferStore = new TransferStore();

export function useTransfers() {
  return useSyncExternalStore(transferStore.subscribe, transferStore.getSnapshot);
}

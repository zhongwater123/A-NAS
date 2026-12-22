import { focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tus = vi.hoisted(() => {
  // FakeUpload stands in for tus-js-client: tests answer its requests.
  class FakeUpload {
    url: string | null;
    started = 0;
    aborted = 0;
    constructor(
      readonly file: File,
      readonly options: Record<string, any>,
    ) {
      this.url = options.uploadUrl ?? null;
      options.urlStorage = {
        findUploadsByFingerprint: async () => previousUploads,
        addUpload: async (_fingerprint: string, entry: { uploadUrl: string }) => {
          const urlStorageKey = `saved:${previousUploads.length}`;
          previousUploads.push({ ...entry, urlStorageKey });
          return urlStorageKey;
        },
        removeUpload: async (key: string) => {
          const index = previousUploads.findIndex((entry) => entry.urlStorageKey === key);
          if (index >= 0) previousUploads.splice(index, 1);
        },
      };
      uploads.push(this);
    }
    start() {
      this.started += 1;
    }
    async findPreviousUploads() {
      return previousUploads;
    }
    resumeFromPreviousUpload(previous: { uploadUrl: string }) {
      this.url = previous.uploadUrl;
    }
    async complete() {
      const saved = previousUploads.find((entry) => entry.uploadUrl === this.url);
      if (this.options.removeFingerprintOnSuccess && saved?.urlStorageKey)
        await this.options.urlStorage.removeUpload(saved.urlStorageKey);
      this.options.onSuccess();
    }
    abort() {
      this.aborted += 1;
      return Promise.resolve();
    }
    created(id: string) {
      this.url = `http://nas/api/v1/uploads/${id}`;
      this.options.onUploadUrlAvailable();
    }
    fail(method: string, status: number, code = "", receiptState?: "failed" | "canceled" | "lost" | "unknown") {
      const error = Object.assign(new Error(`${method} ${status}`), {
        originalRequest: { getMethod: () => method },
        originalResponse: status
          ? {
              getStatus: () => status,
              getBody: () => (code ? JSON.stringify({ error: { code, message: code } }) : ""),
              getHeader: (name: string) => (name === "Upload-Receipt-State" ? receiptState : undefined),
            }
          : null,
      });
      const retries = this.options.onShouldRetry(error);
      this.options.onError(error);
      return retries;
    }
    // Termination at another destination, as tus-js-client sends it.
    static terminate(url: string, options: Record<string, any>) {
      terminated.push({ url, headers: options.headers });
      return Promise.resolve();
    }
  }
  const uploads: FakeUpload[] = [];
  const terminated: { url: string; headers: Record<string, string> }[] = [];
  const previousUploads: { uploadUrl: string; urlStorageKey?: string }[] = [];
  return { FakeUpload, uploads, terminated, previousUploads };
});
vi.mock("tus-js-client", () => ({ Upload: tus.FakeUpload }));

const api = vi.hoisted(() => ({ sessionEnded: vi.fn() }));
vi.mock("../api/client", async (original) => ({
  ...(await original<typeof import("../api/client")>()),
  sessionEnded: api.sessionEnded,
}));

import { APIError, csrfHeader } from "../api/client";
import { transfer, transfersHandlers } from "../test/handlers/transfers";
import { server } from "../test/server";
import type { Transfer } from "./api";
import * as transferAPI from "./api";
import { transferItems } from "./model";
import { classifyUploadError, hasFailedReceipt, TransferStore, type UploadTarget } from "./store";

const target: UploadTarget = {
  spaceId: "space:shared",
  spaceKind: "shared",
  parentId: "file:photos",
  folders: [{ id: "file:photos", name: "照片" }],
};
const file = (name: string, size = 10, lastModified = 1_760_000_000_000) =>
  new File(["x".repeat(size)], name, { lastModified });

// listed is what the NAS lists for the account; calls are the changes asked of it.
let listed: Transfer[];
let calls: Array<{ path: string; method: string }>;
let store: TransferStore;

beforeEach(() => {
  // The clock stands still unless a test moves it, so speeds come out exact.
  // MSW's interceptors answer on setImmediate, which stays real.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  tus.uploads.length = 0;
  tus.terminated.length = 0;
  tus.previousUploads.length = 0;
  listed = [];
  api.sessionEnded.mockReset();
  const transfers = transfersHandlers(() => listed);
  calls = transfers.sent;
  server.use(...transfers.handlers);
  store = new TransferStore();
  store.attach("user:alice");
});

afterEach(() => {
  store.reset();
  vi.useRealTimers();
});

const phases = () => store.getSnapshot().uploads.map((upload) => upload.phase);

describe("the upload queue", () => {
  it("counts tus acknowledgements separately from bytes that were only sent", () => {
    store.enqueue([{ file: file("a.mov") }], target);
    const [upload] = tus.uploads;
    const acknowledge = (url: string, offset: number, status = 204) =>
      upload.options.onAfterResponse(
        { getMethod: () => "PATCH", getURL: () => url },
        { getStatus: () => status, getHeader: () => String(offset) },
      );
    upload.options.onProgress(9);
    expect(store.getSnapshot().uploads[0].confirmed).toBeUndefined();
    acknowledge("/api/v1/uploads/first", 4);
    acknowledge("/api/v1/uploads/first", 2);
    acknowledge("/api/v1/uploads/first", 8, 409);
    expect(store.getSnapshot().uploads[0].confirmed).toBe(4);
    acknowledge("/api/v1/uploads/restarted", 3);
    acknowledge("/api/v1/uploads/restarted", 5);
    expect(store.getSnapshot().uploads[0].confirmed).toBe(9);
  });

  it("resumes only scoped photo uploads once the app unlocks their queue", async () => {
    let allowed = false;
    const endpoint = "/api/v1/photos/uploads";
    const destination = { endpoint, metadata: { libraryId: "mine" }, resumeKey: "work:a", mayStart: () => allowed };
    tus.previousUploads.push(
      { uploadUrl: `${endpoint}/kept` },
      { uploadUrl: `https://unrelated.test${endpoint}/different-origin` },
    );
    store.enqueue([{ file: file("a.mov") }], { ...target, destination });
    expect(tus.uploads).toHaveLength(0);
    allowed = true;
    store.reconsiderQueue();
    const [upload] = tus.uploads;
    // The queue saves and drops the address itself; tus-js-client does neither.
    expect(upload.options.storeFingerprintForResuming).toBe(false);
    expect(upload.options.removeFingerprintOnSuccess).toBe(false);
    expect(await upload.options.fingerprint()).toContain("work:a");
    await vi.waitFor(() => expect(upload.started).toBe(1));
    expect(upload.options.endpoint).toBeNull();
    expect(upload.url).toBe(`${endpoint}/kept`);
  });

  it("recovers the completed tus URL after reload while the album is still creating the asset", async () => {
    const endpoint = "/api/v1/photos/uploads";
    const url = `${endpoint}/kept`;
    const destination = {
      endpoint,
      metadata: { libraryId: "mine" },
      resumeKey: "work:a",
      retainResumeUntilProcessed: true,
    };
    store.enqueue([{ file: file("a.mov") }], { ...target, destination });
    const [first] = tus.uploads;
    await vi.waitFor(() => expect(first.started).toBe(1));
    first.url = url;
    first.options.onUploadUrlAvailable();
    // The queue saves the address the destination confirmed.
    await vi.waitFor(() => expect(tus.previousUploads.map((entry) => entry.uploadUrl)).toEqual([url]));
    await first.complete();
    expect(tus.previousUploads).toHaveLength(1);

    // The browser closed after the bytes but before the album's final status.
    store.reset();
    store = new TransferStore();
    store.attach("user:alice");
    store.enqueue([{ file: file("a.mov") }], { ...target, destination });
    const [, reopened] = tus.uploads;
    await vi.waitFor(() => expect(reopened.started).toBe(1));
    expect(reopened.options.endpoint).toBeNull();
    expect(reopened.url).toBe(url);
    await reopened.complete();
    const [task] = store.getSnapshot().uploads;
    const sent = await store.settled(task.key);
    expect(sent?.transferId).toBe("kept");
    expect(tus.previousUploads).toHaveLength(1);
    await sent?.forgetResume?.(); // The album has now acknowledged the asset.
    expect(tus.previousUploads).toEqual([]);
  });

  it("keeps a saved photo upload after an inconclusive HEAD and restarts only when it is missing", async () => {
    const endpoint = "/api/v1/photos/uploads";
    const destination = { endpoint, metadata: { libraryId: "mine" }, resumeKey: "work:a" };
    tus.previousUploads.push({ uploadUrl: `${endpoint}/kept` });
    store.enqueue([{ file: file("a.mov") }], { ...target, destination });
    const [saved] = tus.uploads;
    await vi.waitFor(() => expect(saved.started).toBe(1));
    saved.fail("HEAD", 503);
    expect(tus.uploads).toHaveLength(1);
    const [task] = store.getSnapshot().uploads;
    expect(task).toMatchObject({ phase: "failed", transferId: "kept" });
    store.resume(task.key);
    const retry = tus.uploads[1];
    expect(retry.options.endpoint).toBeNull();
    expect(retry.url).toBe(`${endpoint}/kept`);
    retry.fail("HEAD", 404);
    expect(tus.uploads[2].options.endpoint).toBe(endpoint);
    expect(tus.uploads[2].url).toBeNull();
  });

  // Only the NAS's own uploads report a failed receipt (Upload-Receipt-State);
  // even if a destination's did, the queue resumes its own address and does
  // not look up a saved one.
  it("resumes a photo upload's own address on retry, whatever its receipt said", async () => {
    const endpoint = "/api/v1/photos/uploads";
    const destination = { endpoint, metadata: { libraryId: "mine" }, resumeKey: "work:a" };
    store.enqueue([{ file: file("a.mov") }], { ...target, destination });
    const [first] = tus.uploads;
    await vi.waitFor(() => expect(first.started).toBe(1));
    first.url = `${endpoint}/up-1`;
    first.options.onUploadUrlAvailable();
    tus.previousUploads.push({ uploadUrl: `${endpoint}/stale`, urlStorageKey: "venus:stale" });
    first.fail("PATCH", 423, "", "failed");
    const [task] = store.getSnapshot().uploads;
    expect(task).toMatchObject({ phase: "failed", transferId: "up-1", error: { code: "upload_receipt_failed" } });
    expect(hasFailedReceipt(task)).toBe(false);
    store.retry(task.key);
    const second = tus.uploads[1];
    expect(second.options.endpoint).toBeNull();
    expect(second.url).toBe(`${endpoint}/up-1`);
    expect(second.started).toBe(1);
  });

  it("detaches a photo upload locally without terminating its tus URL", async () => {
    const endpoint = "/api/v1/photos/uploads";
    store.enqueue([{ file: file("a.mov") }], { ...target, destination: { endpoint, metadata: {} } });
    const [task] = store.getSnapshot().uploads;
    const [active] = tus.uploads;
    active.created("existing");
    const settled = store.settled(task.key);
    store.detach(task.key);
    expect(await settled).toBeUndefined();
    expect(active.aborted).toBe(1);
    expect(tus.terminated).toEqual([]);
  });

  it("ignores what a photo upload answers after it was canceled", async () => {
    const endpoint = "/api/v1/photos/uploads";
    const arrived: UploadTarget[] = [];
    const stop = store.onUploaded((target) => arrived.push(target));
    store.enqueue([{ file: file("a.mov") }], { ...target, destination: { endpoint, metadata: {} } });
    const [task] = store.getSnapshot().uploads;
    const [canceled] = tus.uploads;
    canceled.created("up-a");
    store.cancel(task.key);
    // The last PATCH was already on its way: its answers belong to no upload now.
    canceled.options.onProgress(task.size);
    canceled.options.onSuccess();
    canceled.fail("PATCH", 500);
    expect(store.getSnapshot().uploads[0]).toMatchObject({ phase: "canceled", transferred: 0 });
    expect(arrived).toEqual([]);
    expect(tus.terminated.map((call) => call.url)).toEqual([`${endpoint}/up-a`]);
    stop();
  });

  it("counts a resumed upload's own answers, not those of the attempt it replaced", () => {
    store.enqueue([{ file: file("a.mov") }], target);
    const [task] = store.getSnapshot().uploads;
    const [first] = tus.uploads;
    first.created("t1");
    store.pause(task.key);
    store.resume(task.key);
    const second = tus.uploads[1];
    expect(second.options.uploadUrl).toContain("t1");
    // The paused attempt answers late; only the running one may finish the task.
    first.options.onSuccess();
    first.options.onProgress(task.size);
    expect(store.getSnapshot().uploads[0]).toMatchObject({ phase: "running", transferred: 0 });
    second.options.onSuccess();
    expect(store.getSnapshot().uploads[0]).toMatchObject({ phase: "completed", transferred: task.size });
  });

  it("refreshes after clearing history even if the first list is still pending", async () => {
    store.reset();
    let answer!: (items: Transfer[]) => void;
    const first = new Promise<Transfer[]>((resolve) => {
      answer = resolve;
    });
    const list = vi.spyOn(transferAPI, "listTransfers").mockReturnValueOnce(first).mockResolvedValue([]);
    try {
      store.attach("user:alice");
      const clearing = store.clearFinished();
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2), { timeout: 600 });
      expect(list.mock.calls[0][0]?.aborted).toBe(true);
      answer([transfer({ id: "removed" })]);
      await clearing;
      expect(store.getSnapshot().server).toEqual([]);
    } finally {
      answer([]);
      list.mockRestore();
    }
  });

  it("polls again after failure, preserving the last list, and stops on sign-out", async () => {
    await store.refresh();
    const current = transfer({ id: "recent" });
    const list = vi
      .spyOn(transferAPI, "listTransfers")
      .mockResolvedValueOnce([current])
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue([]);
    focusManager.setFocused(false);
    const unwatch = store.watch();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getSnapshot().server).toEqual([current]);
      await vi.advanceTimersByTimeAsync(1500);
      expect(list).toHaveBeenCalledTimes(2);
      expect(store.getSnapshot().server).toEqual([current]);
      await vi.advanceTimersByTimeAsync(1500);
      expect(store.getSnapshot().server).toEqual([]);
      store.reset();
      await vi.advanceTimersByTimeAsync(30000);
      expect(list).toHaveBeenCalledTimes(3);
    } finally {
      focusManager.setFocused(undefined);
      unwatch();
      list.mockRestore();
    }
  });
  it.each(["same", "different"])("ignores a delayed list after a newer poll for the %s account", async (account) => {
    await store.refresh();
    const old = transfer({ id: "old" });
    const recent = transfer({ id: "recent" });
    let answer!: (items: Transfer[]) => void;
    const first = new Promise<Transfer[]>((resolve) => {
      answer = resolve;
    });
    const list = vi.spyOn(transferAPI, "listTransfers").mockReturnValueOnce(first).mockResolvedValue([recent]);
    try {
      const pending = store.refresh();
      if (account === "different") store.attach("user:bob");
      else await store.refresh();
      await vi.waitFor(() => expect(store.getSnapshot().server).toEqual([recent]));
      answer([old]);
      await pending;
      expect(store.getSnapshot().server).toEqual([recent]);
    } finally {
      list.mockRestore();
    }
  });
  it("sends three files at a time and continues when one finishes", async () => {
    const uploaded = vi.fn();
    store.onUploaded(uploaded);
    store.enqueue(
      ["a.jpg", "b.jpg", "c.jpg", "d.jpg"].map((name) => ({ file: file(name) })),
      target,
    );
    expect(tus.uploads).toHaveLength(3);
    expect(phases()).toEqual(["running", "running", "running", "queued"]);
    expect(tus.uploads[0].options.endpoint).toBe("/api/v1/uploads");
    expect(tus.uploads[0].options.metadata).toMatchObject({
      filename: "a.jpg",
      spaceId: "space:shared",
      parentId: "file:photos",
      conflict: "ask",
      relativePath: "",
    });

    tus.uploads[0].created("upload-a");
    tus.uploads[0].options.onProgress(5, 10);
    await vi.advanceTimersByTimeAsync(200);
    expect(store.getSnapshot().uploads[0]).toMatchObject({ transferId: "upload-a", transferred: 5 });
    tus.uploads[0].options.onSuccess();
    expect(phases()).toEqual(["completed", "running", "running", "running"]);
    expect(uploaded).toHaveBeenCalledWith(target);
    expect(store.unfinished()).toBe(3);
  });

  it.each([
    ["pausing everything", () => store.pauseAll(), "paused"],
    ["pausing a batch", (batch: string) => store.pauseBatch(batch), "paused"],
    ["canceling a batch", (batch: string) => store.cancelBatch(batch), "canceled"],
  ])("starts none of the queued files when %s", (_, change, phase) => {
    const batch = store.enqueue(
      ["a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg", "f.jpg"].map((name) => ({ file: file(name) })),
      target,
    );
    change(batch);
    expect(tus.uploads).toHaveLength(3);
    expect(phases()).toEqual(Array(6).fill(phase));
    store.enqueue([{ file: file("later.jpg") }], target);
    expect(tus.uploads).toHaveLength(4);
  });

  it("asks once about taken names and remembers the answer for the batch", () => {
    const batch = store.enqueue([{ file: file("a.jpg") }, { file: file("b.jpg") }], target);
    tus.uploads[0].fail("POST", 409, "name_conflict");
    expect(phases()).toEqual(["conflict", "running"]);
    store.resolveConflicts(batch, "rename", true);
    expect(tus.uploads[2].options.metadata.conflict).toBe("rename");
    // A later conflict of the same batch follows the remembered answer.
    tus.uploads[1].fail("POST", 409, "name_conflict");
    expect(tus.uploads[3].options.metadata.conflict).toBe("rename");
    const other = store.enqueue([{ file: file("c.jpg") }], target);
    tus.uploads[4].fail("POST", 409, "name_conflict");
    store.resolveConflicts(other, "skip", false);
    expect(store.getSnapshot().uploads.at(-1)?.phase).toBe("skipped");
  });

  it("waits for the network and resumes every upload where it stopped", async () => {
    store.enqueue([{ file: file("a.jpg") }, { file: file("b.jpg") }], target);
    tus.uploads[0].created("upload-a");
    tus.uploads[1].created("upload-b");
    tus.uploads[0].fail("PATCH", 0);
    expect(store.getSnapshot().holds).toEqual(["offline"]);
    expect(phases()).toEqual(["waiting", "waiting"]);
    expect(tus.uploads[1].aborted).toBe(1);
    window.dispatchEvent(new Event("online"));
    expect(phases()).toEqual(["running", "running"]);
    // Known uploads resume by address and never start a second copy.
    expect(tus.uploads[2].options).toMatchObject({ endpoint: null, uploadUrl: "/api/v1/uploads/upload-a" });
    expect(tus.uploads[3].options).toMatchObject({ endpoint: null, uploadUrl: "/api/v1/uploads/upload-b" });
  });

  it("does not abort an empty file waiting for its only reply when another file pauses the queue", () => {
    store.enqueue([{ file: file("empty", 0) }, { file: file("full") }], target);
    const task = store.getSnapshot().uploads[0];
    tus.uploads[1].fail("PATCH", 507, "insufficient_storage");
    store.pause(task.key);
    store.release("space");
    expect(tus.uploads.filter((u) => u.file.name === "empty")).toHaveLength(1);
    expect(tus.uploads[0].aborted).toBe(0);
    tus.uploads[0].options.onSuccess();
    expect(phases()[0]).toBe("completed");
  });

  it("does not claim cancellation when an empty upload might already be saved", () => {
    store.enqueue([{ file: file("empty", 0) }], target);
    const key = store.getSnapshot().uploads[0].key;
    store.cancel(key);
    store.retry(key);
    expect(tus.uploads).toHaveLength(1);
    expect(store.getSnapshot().uploads[0].error?.code).toBe("upload_creation_unconfirmed");
  });

  it("cannot resume a save with an unknown result as a failed upload", () => {
    store.enqueue([{ file: file("uncertain") }], target);
    tus.uploads[0].created("uncertain");
    expect(tus.uploads[0].fail("HEAD", 423, "", "unknown")).toBe(false);
    const task = store.getSnapshot().uploads[0];
    expect(task.error?.code).toBe("upload_result_unknown");
    store.resumeBatch(task.batch);
    store.retry(task.key);
    expect(tus.uploads).toHaveLength(1);
  });

  it("holds the queue while the volume is full until the user continues", () => {
    store.enqueue(
      [{ file: file("a.jpg") }, { file: file("b.jpg") }, { file: file("c.jpg") }, { file: file("d.jpg") }],
      target,
    );
    // A file too large to fit fails alone before sending anything.
    tus.uploads[0].fail("POST", 507, "insufficient_storage");
    expect(phases()).toEqual(["failed", "running", "running", "running"]);
    expect(store.getSnapshot().uploads[0].error?.code).toBe("file_too_large");
    // The volume filling up mid-way holds every upload.
    tus.uploads[1].fail("PATCH", 507, "insufficient_storage");
    expect(store.getSnapshot().holds).toEqual(["space"]);
    expect(phases()).toEqual(["failed", "waiting", "waiting", "waiting"]);
    expect(tus.uploads).toHaveLength(4);
    store.release("space");
    expect(phases()).toEqual(["failed", "running", "running", "running"]);
  });

  it("pauses on an expired session and continues after the same account signs in", () => {
    store.enqueue([{ file: file("a.jpg") }], target);
    tus.uploads[0].created("upload-a");
    tus.uploads[0].fail("PATCH", 401, "authentication_required");
    expect(api.sessionEnded).toHaveBeenCalled();
    expect(store.getSnapshot().holds).toEqual(["session"]);
    store.attach("user:alice");
    expect(phases()).toEqual(["running"]);
    expect(tus.uploads[1].options.uploadUrl).toBe("/api/v1/uploads/upload-a");
    store.attach("user:bob");
    expect(store.getSnapshot().uploads).toEqual([]);
  });

  it("starts a lost upload again once, and fails the folder's uploads when it is gone", async () => {
    store.enqueue([{ file: file("a.jpg") }], target);
    tus.uploads[0].created("upload-a");
    tus.uploads[0].fail("PATCH", 404, "ERR_UPLOAD_NOT_FOUND", "lost");
    expect(store.getSnapshot().uploads[0]).toMatchObject({
      phase: "running",
      restarted: true,
      transferred: 0,
      superseded: ["upload-a"],
    });
    expect(tus.uploads[1].options.endpoint).toBe("/api/v1/uploads");
    // The NAS's record of the lost upload goes; the restarted one replaces it.
    // (A request reaches MSW's handlers a few turns of the event loop later.)
    await vi.waitFor(() => expect(calls).toContainEqual({ path: "/api/v1/transfers/upload-a", method: "DELETE" }));
    tus.uploads[1].created("upload-a2");
    tus.uploads[1].fail("HEAD", 404, "", "lost");
    expect(store.getSnapshot().uploads[0]).toMatchObject({ phase: "failed", error: { code: "upload_lost" } });

    store.enqueue(
      ["b", "c", "d", "e"].map((name) => ({ file: file(name) })),
      target,
    );
    // The folder went away while b was being sent.
    tus.uploads[2].fail("PATCH", 404, "not_found");
    expect(phases().slice(1)).toEqual(["failed", "running", "running", "failed"]);
  });

  it("sends files to another destination resumably, apart from the NAS's transfer list", async () => {
    const photos: UploadTarget = {
      spaceId: "",
      spaceKind: "private",
      folders: [],
      parentId: "",
      label: "相册 · 我的图库",
      destination: { endpoint: "/api/v1/photos/uploads", metadata: { libraryId: "library:mine", reuse: "true" } },
    };
    store.enqueue([{ file: file("a.mp4") }, { file: file("b.mp4") }], photos);
    const [a, b] = store.getSnapshot().uploads;
    expect(tus.uploads[0].options).toMatchObject({ endpoint: "/api/v1/photos/uploads", uploadUrl: null });
    expect(tus.uploads[0].options.metadata).toEqual({
      filename: "a.mp4",
      lastModified: "1760000000000",
      libraryId: "library:mine",
      reuse: "true",
    });
    tus.uploads[0].created("up-a");
    tus.uploads[1].created("up-b");
    // Offline, it waits and resumes at the destination's address.
    tus.uploads[0].fail("PATCH", 0);
    window.dispatchEvent(new Event("online"));
    expect(tus.uploads[2].options).toMatchObject({ endpoint: null, uploadUrl: "/api/v1/photos/uploads/up-a" });
    const settled = store.settled(a.key);
    tus.uploads[2].options.onSuccess();
    expect(await settled).toMatchObject({ phase: "completed", transferId: "up-a" });
    // Pausing and canceling ask the destination, never the transfer list.
    store.pause(b.key);
    store.cancel(b.key);
    expect(tus.terminated.map((call) => call.url)).toEqual(["/api/v1/photos/uploads/up-b"]);
    expect(tus.terminated[0].headers).toEqual(csrfHeader("DELETE"));
    expect(await store.settled(b.key)).toMatchObject({ phase: "canceled" });
    // Dismissing what was sent there leaves the NAS's transfer list alone too.
    store.dismiss(a.key);
    store.dismiss(b.key);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
  });

  it("fails a sent file its destination refused, and sends it again from the start unless that cannot help", async () => {
    const photos: UploadTarget = {
      spaceId: "",
      spaceKind: "private",
      folders: [],
      parentId: "",
      label: "相册 · 我的图库",
      destination: { endpoint: "/api/v1/photos/uploads", metadata: { libraryId: "library:mine", directoryId: "" } },
    };
    store.enqueue([{ file: file("a.mp4") }, { file: file("b.mp4") }], photos);
    const [a, b] = store.getSnapshot().uploads;
    tus.uploads[0].created("up-a");
    tus.uploads[1].created("up-b");
    tus.uploads[0].options.onSuccess();
    tus.uploads[1].options.onSuccess();
    expect(phases()).toEqual(["completed", "completed"]);

    // The library could not import a: the transfer center shows why.
    store.refuse(
      a.key,
      { code: "internal_error", message: "the upload could not be imported" },
      "相册没能导入这个文件",
      false,
    );
    expect(store.getSnapshot().uploads[0]).toMatchObject({ phase: "failed", transferId: undefined, transferred: 0 });
    expect(transferItems(store.getSnapshot()).find((item) => item.name === "a.mp4")).toMatchObject({
      status: "failed",
      failure: "相册没能导入这个文件",
    });
    // Sending it again starts over: the library kept nothing of it.
    store.resume(a.key);
    expect(tus.uploads[2].options).toMatchObject({ endpoint: "/api/v1/photos/uploads", uploadUrl: null });
    expect(store.getSnapshot().uploads[0].refused).toBeUndefined();

    // b cannot be read at all: sending it again would fail the same way.
    store.refuse(b.key, { code: "unreadable_media", message: "video unreadable" }, "视频无法读取", true);
    store.resume(b.key);
    store.resumeBatch(b.batch);
    expect(store.getSnapshot().uploads[1]).toMatchObject({ phase: "failed", refused: { lasting: true } });
    expect(tus.uploads).toHaveLength(3);
  });

  it("retries only what followed a file its destination took, never sending it again", () => {
    const photos: UploadTarget = {
      spaceId: "",
      spaceKind: "private",
      folders: [],
      parentId: "",
      label: "相册 · 我的图库",
      destination: { endpoint: "/api/v1/photos/uploads", metadata: { libraryId: "library:mine", directoryId: "" } },
    };
    store.enqueue([{ file: file("a.jpg") }], photos);
    const [a] = store.getSnapshot().uploads;
    tus.uploads[0].created("up-a");
    tus.uploads[0].options.onSuccess();
    // The library took it; adding it to its album failed.
    const redo = vi.fn();
    store.refuse(a.key, { code: "photos_unavailable", message: "" }, "相册服务暂时不可用", false, redo);
    expect(store.getSnapshot().uploads[0]).toMatchObject({
      phase: "failed",
      transferId: undefined,
      transferred: a.size,
      refused: { text: "相册服务暂时不可用", lasting: false },
    });
    store.retry(a.key);
    expect(redo).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().uploads[0]).toMatchObject({ phase: "completed", refused: undefined });
    expect(tus.uploads).toHaveLength(1);
    // Failing again asks for another redo; a cancel forgets it.
    store.refuse(a.key, { code: "photos_unavailable", message: "" }, "相册服务暂时不可用", false, redo);
    store.cancel(a.key);
    store.retry(a.key);
    expect(redo).toHaveBeenCalledTimes(1);
  });

  it("tells destinations apart by metadata and fails only the file that does not fit", () => {
    const library = (libraryId: string): UploadTarget => ({
      spaceId: "",
      spaceKind: "private",
      folders: [],
      parentId: "",
      label: `相册 · ${libraryId}`,
      destination: { endpoint: "/api/v1/photos/uploads", metadata: { libraryId, directoryId: "" } },
    });
    // Three run; one waits for each library.
    store.enqueue([{ file: file("a.mp4") }, { file: file("b.mp4") }, { file: file("c.mp4") }], library("library:mine"));
    store.enqueue([{ file: file("d.mp4") }], library("library:mine"));
    store.enqueue([{ file: file("e.mp4") }], library("library:shared"));
    // The first library is gone: its queued upload fails with it, the other
    // library's does not.
    tus.uploads[0].fail("POST", 404, "not_found");
    expect(phases()).toEqual(["failed", "running", "running", "failed", "running"]);
    // 507 on creating an upload there is this file not fitting: the others
    // go on.
    tus.uploads[1].fail("POST", 507, "insufficient_storage");
    expect(store.getSnapshot().holds).toEqual([]);
    expect(store.getSnapshot().uploads[1]).toMatchObject({ phase: "failed", error: { code: "file_too_large" } });
    expect(phases()).toEqual(["failed", "failed", "running", "failed", "running"]);
    // 507 on a part is the volume filling up: the queue waits for space.
    tus.uploads[2].fail("PATCH", 507, "insufficient_storage");
    expect(store.getSnapshot().holds).toEqual(["space"]);
  });

  it("tells a follower when a failed upload is sent again, and counts work left after sending", async () => {
    store.enqueue([{ file: file("a.jpg") }], target);
    const key = store.getSnapshot().uploads[0].key;
    tus.uploads[0].fail("POST", 422, "validation_failed");
    expect(phases()).toEqual(["failed"]);
    const reopened = store.reopened(key);
    store.retry(key);
    expect(await reopened).toBe(true);
    // Gone from the list, it is not sent again.
    store.cancel(key);
    const gone = store.reopened(key);
    store.reset();
    expect(await gone).toBe(false);

    let finish = () => undefined as void;
    const following = store.followUp(() => new Promise<void>((resolve) => (finish = resolve)));
    expect(store.unfinished()).toBe(1);
    finish();
    await following;
    expect(store.unfinished()).toBe(0);

    // Signing out aborts what is left and stops counting it, even before
    // the work notices.
    let seen: AbortSignal | undefined;
    let end = () => undefined as void;
    const left = store.followUp((signal) => {
      seen = signal;
      return new Promise<void>((resolve) => (end = resolve));
    });
    expect(store.unfinished()).toBe(1);
    store.reset();
    expect(seen?.aborted).toBe(true);
    expect(store.unfinished()).toBe(0);
    end();
    await left;
    expect(store.unfinished()).toBe(0);
    const next = store.followUp(async (signal) => signal.aborted);
    expect(await next).toBe(false);
  });

  it("pauses, resumes and cancels on the NAS as well", async () => {
    listed = [transfer({ id: "upload-a", direction: "upload", state: "running", finishedAt: undefined })];
    store.enqueue([{ file: file("a.jpg") }], target);
    tus.uploads[0].created("upload-a");
    store.pause(store.getSnapshot().uploads[0].key);
    expect(tus.uploads[0].aborted).toBe(1);
    expect(phases()).toEqual(["paused"]);
    await vi.waitFor(() => expect(calls).toContainEqual({ path: "/api/v1/transfers/upload-a/pause", method: "POST" }));
    store.resume(store.getSnapshot().uploads[0].key);
    expect(tus.uploads[1].options.uploadUrl).toBe("/api/v1/uploads/upload-a");
    store.cancel(store.getSnapshot().uploads[0].key);
    await vi.waitFor(() => expect(phases()).toEqual(["canceled"]));
    expect(calls).toContainEqual({ path: "/api/v1/transfers/upload-a/cancel", method: "POST" });
  });

  it("matches files picked again to uploads a closed page left behind", async () => {
    const left = (id: string, name: string, size: number, lastModified: number): Transfer => ({
      id,
      direction: "upload",
      kind: "file",
      name,
      location: { spaceId: "space:shared", spaceKind: "shared", folders: [{ id: "file:photos", name: "照片" }] },
      totalBytes: size,
      transferredBytes: 4,
      bytesPerSecond: 0,
      state: "interrupted",
      batch: "b-old",
      lastModified,
      createdAt: "2026-10-12T08:00:00Z",
      updatedAt: "2026-10-12T08:00:00Z",
    });
    listed = [left("upload-x", "x.mov", 10, 1), left("upload-y", "y.mov", 10, 2)];
    await store.refresh();
    const result = store.reattach([file("x.mov", 10, 1), file("y.mov", 10, 99), file("z.mov", 10, 1)]);
    expect(result).toEqual({ matched: 1, ambiguous: 0, unmatched: 2 });
    expect(tus.uploads[0].options).toMatchObject({ uploadUrl: "/api/v1/uploads/upload-x", endpoint: null });
    expect(store.getSnapshot().uploads[0]).toMatchObject({ transferred: 4, target: { parentId: "file:photos" } });
  });

  it("shows the upload speed of a batch of files too short to have their own", async () => {
    store.enqueue(
      Array.from({ length: 9 }, (_, index) => ({ file: file(`photo-${index}.jpg`, 4_000_000) })),
      target,
    );
    for (let index = 0; index < 9; index += 1) {
      await vi.advanceTimersByTimeAsync(100);
      const upload = tus.uploads[index];
      upload.options.onProgress(2_000_000, 4_000_000);
      upload.options.onSuccess();
    }
    const batch = store.getSnapshot().batches[0].id;
    const { rates } = store.getSnapshot();
    // 36 MB in 0.9 s, measured over at least a second.
    expect(rates.upload).toBeGreaterThan(30_000_000);
    expect(rates.batches[batch]).toBe(rates.upload);
    expect(store.getSnapshot().uploads.every((upload) => upload.phase === "completed")).toBe(true);
    // Once nothing moves the speed falls to zero by itself.
    await vi.advanceTimersByTimeAsync(4000);
    expect(store.getSnapshot().rates.upload).toBe(0);
  });

  it("does not show a burst of speed when a running upload reports a part late", async () => {
    store.enqueue([{ file: file("film.mkv", 32_000_000) }], target);
    await vi.advanceTimersByTimeAsync(100);
    tus.uploads[0].options.onProgress(8_000_000, 32_000_000);
    // The next part takes 4 s to be taken, longer than the speed window.
    await vi.advanceTimersByTimeAsync(4000);
    tus.uploads[0].options.onProgress(16_000_000, 32_000_000);
    const snapshot = store.getSnapshot();
    const batch = snapshot.batches[0].id;
    // 8 MB over the last 3 s or so, not 8 MB in the last second.
    for (const speed of [snapshot.rates.upload, snapshot.rates.batches[batch], snapshot.uploads[0].speed]) {
      expect(speed).toBeGreaterThan(2_000_000);
      expect(speed).toBeLessThan(3_000_000);
    }
  });

  it("measures downloads by what the NAS sent between polls", async () => {
    const download = (sent: number, state: Transfer["state"]): Transfer => ({
      id: "download-1",
      direction: "download",
      kind: "file",
      name: "film.mkv",
      location: { spaceId: target.spaceId, spaceKind: target.spaceKind, folders: target.folders },
      totalBytes: 100_000_000,
      transferredBytes: sent,
      bytesPerSecond: 0,
      state,
      createdAt: "2026-10-13T08:00:00Z",
      updatedAt: "2026-10-13T08:00:00Z",
    });
    // Let the attach read finish before changing what the NAS returns.
    if (!store.getSnapshot().loaded) {
      await new Promise<void>((resolve) => {
        const unsubscribe = store.subscribe(() => {
          if (!store.getSnapshot().loaded) return;
          unsubscribe();
          resolve();
        });
      });
    }
    listed = [download(0, "pending")];
    await store.refresh();
    expect(store.getSnapshot().server).toEqual(listed);
    // Move the clock without firing the automatic poll beside this explicit read.
    vi.setSystemTime(Date.now() + 1500);
    listed = [download(30_000_000, "running")];
    await store.refresh();
    expect(store.getSnapshot().rates.download).toBe(20_000_000);
    // A download finishing between two polls still counts.
    vi.setSystemTime(Date.now() + 1500);
    listed = [download(100_000_000, "completed")];
    await store.refresh();
    expect(store.getSnapshot().rates.download).toBeGreaterThan(30_000_000);
  });

  it("answers a batch's conflicts in advance when asked to", () => {
    store.enqueue([{ file: file("Heat (1995).mkv") }], target, { choice: "skip" });
    tus.uploads[0].fail("POST", 409, "name_conflict");
    expect(phases()).toEqual(["skipped"]);
    expect(tus.uploads).toHaveLength(1);
  });

  it("only sends an upload again after the NAS has confirmed cancellation", async () => {
    listed = [transfer({ id: "upload-a", direction: "upload", state: "running", finishedAt: undefined })];
    store.enqueue([{ file: file("a.jpg") }], target);
    tus.uploads[0].created("upload-a");
    const key = store.getSnapshot().uploads[0].key;
    store.cancel(key);
    store.retry(key);
    expect(tus.uploads).toHaveLength(1);
    await vi.waitFor(() => expect(phases()).toEqual(["canceled"]));
    store.retry(key);
    expect(store.getSnapshot().uploads[0]).toMatchObject({ phase: "running", transferId: undefined, transferred: 0 });
    expect(tus.uploads[1].options.endpoint).toBe("/api/v1/uploads");
  });

  it("does not send bytes again for a known terminal HEAD without an explicit retry", () => {
    store.enqueue([{ file: file("a.jpg") }], target);
    tus.uploads[0].created("upload-a");
    const key = store.getSnapshot().uploads[0].key;
    expect(tus.uploads[0].fail("HEAD", 423, "", "failed")).toBe(false);
    expect(store.getSnapshot().uploads[0]).toMatchObject({
      phase: "failed",
      transferId: "upload-a",
      error: { code: "upload_receipt_failed" },
    });
    expect(tus.uploads).toHaveLength(1);

    store.retry(key);
    expect(store.getSnapshot().uploads[0]).toMatchObject({ phase: "running", transferId: undefined });
    expect(tus.uploads[1].options.endpoint).toBe("/api/v1/uploads");
    expect(calls).toEqual([]);
  });

  it("keeps a known cancelled receipt without retrying its bytes", () => {
    store.enqueue([{ file: file("a.jpg") }], target);
    tus.uploads[0].created("upload-a");
    expect(tus.uploads[0].fail("HEAD", 423, "", "canceled")).toBe(false);
    expect(store.getSnapshot().uploads[0]).toMatchObject({ phase: "canceled", transferId: "upload-a" });
    expect(tus.uploads).toHaveLength(1);
  });

  it.each([
    ["network", 0, ""],
    ["gateway", 502, ""],
    ["pending", 423, "upload_receipt_pending"],
  ] as const)("does not repeat an empty upload after %s", async (_, status, code) => {
    const empty = file("empty.txt", 0);
    store.enqueue([{ file: empty }], target);
    const key = store.getSnapshot().uploads[0].key;
    expect(tus.uploads[0].fail("POST", status, code)).toBe(false);
    expect(store.getSnapshot().uploads[0]).toMatchObject({
      file: empty,
      phase: "failed",
      error: { code: "upload_creation_unconfirmed" },
    });
    expect(store.getSnapshot().uploads[0].transferId).toBeUndefined();
    store.resume(key);
    store.retry(key);
    store.cancel(key);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(tus.uploads).toHaveLength(1);
    expect(store.getSnapshot().uploads[0].error?.code).toBe("upload_creation_unconfirmed");
    store.dismiss(key);
    expect(store.getSnapshot().uploads).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("asks before the page closes while uploads are unfinished", () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    store.enqueue([{ file: file("a.jpg") }], target);
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
  });
});

describe("classifyUploadError", () => {
  const failure = (method: string, status: number, body = "") =>
    Object.assign(new Error("failed"), {
      originalRequest: { getMethod: () => method },
      originalResponse: { getStatus: () => status, getBody: () => body },
    });
  it("tells what the queue should do", () => {
    expect(classifyUploadError(new Error("NotReadableError"))).toBeInstanceOf(APIError);
    expect(classifyUploadError(new Error("NotReadableError")).kind).toBe("file");
    expect(classifyUploadError(failure("PATCH", 409, "ERR_MISMATCHED_OFFSET: mismatched offset")).kind).toBe("server");
    expect(classifyUploadError(failure("POST", 409, JSON.stringify({ error: { code: "folder_blocked" } }))).kind).toBe(
      "invalid",
    );
    expect(classifyUploadError(failure("PATCH", 423, "ERR_UPLOAD_LOCKED")).kind).toBe("busy");
    expect(classifyUploadError(failure("POST", 423, "ERR_UPLOAD_LOCKED")).kind).toBe("busy");
    expect(
      classifyUploadError(failure("PATCH", 423, JSON.stringify({ error: { code: "upload_receipt_pending" } }))).kind,
    ).toBe("busy");
    expect(
      classifyUploadError(failure("POST", 423, JSON.stringify({ error: { code: "volume_unavailable" } }))).kind,
    ).toBe("volume");
    expect(classifyUploadError(failure("POST", 403, JSON.stringify({ error: { code: "forbidden" } }))).kind).toBe(
      "denied",
    );
    expect(classifyUploadError(failure("PATCH", 410, JSON.stringify({ error: { code: "canceled" } }))).kind).toBe(
      "canceled",
    );
  });
  it("never retries an upload the member did not allow VNAS to start", () => {
    // tus-js-client wraps what onBeforeRequest threw, without a response.
    const refused = Object.assign(new Error("tus: failed to create upload"), {
      originalRequest: { getMethod: () => "POST" },
      originalResponse: null,
      causingError: new APIError(403, "not_allowed_for_vnas", "没有允许 VNAS 这一步，什么都没有改"),
    });
    expect(classifyUploadError(refused)).toMatchObject({
      status: 403,
      kind: "denied",
      code: "not_allowed_for_vnas",
      message: "没有允许 VNAS 这一步，什么都没有改",
    });
  });
});

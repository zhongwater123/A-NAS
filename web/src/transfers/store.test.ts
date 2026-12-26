import { focusManager } from "@tanstack/react-query";
import { HttpResponse } from "msw";
import { Upload } from "tus-js-client";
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
import { deferred } from "../test/deferred";
import { transfer, transfersHandlers } from "../test/handlers/transfers";
import { apiError, http, server } from "../test/server";
import type { Transfer } from "./api";
import * as transferAPI from "./api";
import { transferItems } from "./model";
import { clearFinished, dismiss, reattach } from "./records";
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
  store = new TransferStore(Upload);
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
    expect(upload.options.storeFingerprintForResuming).toBe(true);
    expect(await upload.options.fingerprint()).toContain("work:a");
    expect(upload.options.endpoint).toBeNull();
    expect(upload.url).toBe(`${endpoint}/kept`);
    expect(upload.started).toBe(1);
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
    tus.previousUploads.push({ uploadUrl: url, urlStorageKey: "venus:kept" });
    await first.complete();
    expect(tus.previousUploads).toHaveLength(1);

    // The browser closed after the bytes but before the album's final status.
    store.reset();
    store = new TransferStore(Upload);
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
    const { promise: first, resolve: answer } = deferred<Transfer[]>();
    const list = vi.spyOn(transferAPI, "listTransfers").mockReturnValueOnce(first).mockResolvedValue([]);
    try {
      store.attach("user:alice");
      const clearing = clearFinished(store);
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
      .mockRejectedValueOnce(new Error("still offline"))
      .mockResolvedValue([]);
    focusManager.setFocused(false);
    const unwatch = store.watch();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getSnapshot().server).toEqual([current]);
      await vi.advanceTimersByTimeAsync(1500);
      expect(list).toHaveBeenCalledTimes(2);
      const stale = store.getSnapshot();
      expect(stale).toMatchObject({ server: [current], listError: true });
      await vi.advanceTimersByTimeAsync(1500);
      expect(list).toHaveBeenCalledTimes(3);
      expect(store.getSnapshot()).toBe(stale);
      await vi.advanceTimersByTimeAsync(1500);
      expect(store.getSnapshot().server).toEqual([]);
      expect(store.getSnapshot().listError).toBe(false);
      store.reset();
      await vi.advanceTimersByTimeAsync(30000);
      expect(list).toHaveBeenCalledTimes(4);
    } finally {
      focusManager.setFocused(undefined);
      unwatch();
      list.mockRestore();
    }
  });

  it("joins a running list read on retry and drops its failure on account switch", async () => {
    await store.refresh();
    const late = deferred<Transfer[]>();
    const list = vi
      .spyOn(transferAPI, "listTransfers")
      .mockRejectedValueOnce(new Error("offline"))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValue([]);
    try {
      await store.refresh();
      expect(store.getSnapshot()).toMatchObject({ loaded: true, listError: true });
      const pending = store.refresh();
      const retry = store.retryList();
      const signal = list.mock.calls[1][0];
      expect(list).toHaveBeenCalledTimes(2);
      expect(signal?.aborted).toBe(false);

      store.attach("user:bob");
      expect(signal?.aborted).toBe(true);
      expect(store.getSnapshot()).toMatchObject({ loaded: false, listError: false, server: [] });
      await store.retryList();
      late.reject(new Error("old account's read failed"));
      await Promise.all([pending, retry]);
      expect(list).toHaveBeenCalledTimes(3);
      expect(store.getSnapshot()).toMatchObject({ loaded: true, listError: false, server: [] });
    } finally {
      late.resolve([]);
      list.mockRestore();
    }
  });

  it.each(["same", "different"])("ignores a delayed list after a newer poll for the %s account", async (account) => {
    await store.refresh();
    const old = transfer({ id: "old" });
    const recent = transfer({ id: "recent" });
    const { promise: first, resolve: answer } = deferred<Transfer[]>();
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

  it.each(["batch", "all"])("publishes one complete queue per %s control, including new starts", async (scope) => {
    const files = Array.from({ length: 64 }, (_, i) => ({ file: file(`f${i}`), directories: ["A", "B"] }));
    const batch = store.enqueue(files, target);
    const before = store.getSnapshot().uploads;
    const seen: string[][] = [];
    const stop = store.subscribe(() => seen.push(phases()));
    const pause = () => (scope === "all" ? store.pauseAll() : store.pauseBatch(batch));
    const resume = () => (scope === "all" ? store.resumeAll() : store.resumeBatch(batch));
    pause();
    pause();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(Array(64).fill("paused"));
    expect(tus.uploads.map((upload) => upload.aborted)).toEqual([1, 1, 1]);
    expect(before[0].phase).toBe("running");
    expect(before[3].phase).toBe("queued");

    resume();
    resume();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual(before.map((upload) => upload.phase));
    expect(tus.uploads.slice(3).map((upload) => upload.file.name)).toEqual(["f0", "f1", "f2"]);
    expect(tus.uploads[3].options.metadata.relativePath).toBe("A/B");
    expect(store.getSnapshot().uploads[3].file).toBe(files[3].file);

    const settled = before.map(({ key }) => store.settled(key));
    store.cancelBatch(batch);
    store.cancelBatch(batch);
    stop();
    expect(seen).toHaveLength(3);
    expect(seen[2]).toEqual(Array(64).fill("canceled"));
    expect(tus.uploads.map((upload) => upload.aborted)).toEqual(Array(6).fill(1));
    expect((await Promise.all(settled)).map((upload) => upload?.phase)).toEqual(Array(64).fill("canceled"));
  });

  it("fills freed slots from other batches and keeps each known upload pending until its own receipt", async () => {
    listed = ["a", "b"].map((id) => transfer({ id, direction: "upload", state: "running", finishedAt: undefined }));
    const batch = store.enqueue([{ file: file("a") }, { file: file("b") }], target);
    store.enqueue(
      ["c", "d", "e", "f"].map((name) => ({ file: file(name) })),
      target,
    );
    tus.uploads[0].created("a");
    tus.uploads[1].created("b");
    const before = store.getSnapshot().uploads;
    const seen: string[][] = [];
    const stop = store.subscribe(() => seen.push(phases()));
    store.pauseBatch(batch);
    store.pauseBatch(batch);
    expect(seen).toEqual([["paused", "paused", "running", "running", "running", "queued"]]);
    expect(store.getSnapshot().uploads[2]).toBe(before[2]);
    expect(tus.uploads.map((upload) => upload.file.name)).toEqual(["a", "b", "c", "d", "e"]);
    stop();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    store.resumeBatch(batch);
    expect(phases().slice(0, 2)).toEqual(["queued", "queued"]);
    tus.uploads[2].options.onSuccess();
    expect(tus.uploads[5].options).toMatchObject({ endpoint: null, uploadUrl: "/api/v1/uploads/a" });
    store.cancelBatch(batch);
    store.cancelBatch(batch);
    expect(phases()).toEqual(["canceling", "canceling", "completed", "running", "running", "running"]);
    await vi.waitFor(() => expect(phases().slice(0, 2)).toEqual(["canceled", "canceled"]));
    expect(calls.map((call) => call.path).sort()).toEqual([
      "/api/v1/transfers/a/cancel",
      "/api/v1/transfers/a/pause",
      "/api/v1/transfers/b/cancel",
      "/api/v1/transfers/b/pause",
    ]);
  });

  it("does not let stopped attempts update or finish their replacement", async () => {
    const batch = store.enqueue([{ file: file("a") }], target);
    const old = tus.uploads[0];
    const preparing = old.options.onBeforeRequest({
      getMethod: () => "POST",
      getURL: () => "/api/v1/uploads",
      setHeader: vi.fn(),
    });
    store.pauseBatch(batch);
    store.resumeBatch(batch);
    await expect(preparing).rejects.toThrow("upload was stopped");
    const current = tus.uploads[1];
    current.created("new");
    old.created("old");
    old.options.onProgress(8);
    old.options.onSuccess();
    expect(old.fail("PATCH", 503)).toBe(false);
    expect(store.getSnapshot().uploads[0]).toMatchObject({ phase: "running", transferId: "new", transferred: 0 });
    store.cancelBatch(batch);
    expect(current.aborted).toBe(1);
  });

  it("resumes only paused files globally, and only recoverable failures in a batch", async () => {
    const batch = store.enqueue(
      [{ file: file("empty", 0) }, { file: file("terminal") }, { file: file("retry") }, { file: file("pause") }],
      target,
    );
    tus.uploads[1].created("terminal");
    tus.uploads[1].fail("HEAD", 423, "", "failed");
    tus.uploads[2].fail("POST", 400);
    const reopened = store.reopened(store.getSnapshot().uploads[2].key);
    store.pauseAll();
    expect(phases()).toEqual(["running", "failed", "failed", "paused"]);
    tus.uploads[0].fail("POST", 423, "upload_receipt_pending");
    store.resumeAll();
    expect(phases()).toEqual(["failed", "failed", "failed", "running"]);
    store.resumeBatch(batch);
    expect(await reopened).toBe(true);
    expect(phases()).toEqual(["failed", "failed", "running", "running"]);
    store.cancelBatch(batch);
    expect(phases()).toEqual(["failed", "failed", "canceled", "canceled"]);
    expect(tus.uploads.slice(4).map((upload) => upload.file.name)).toEqual(["pause", "retry"]);
    expect(calls).toEqual([]);
  });

  it("follows the same files when dismissing an earlier record shifts their rows", async () => {
    store.enqueue(
      ["first", "second", "third"].map((name) => ({ file: file(name) })),
      target,
    );
    const [first, second, third] = store.getSnapshot().uploads;
    store.cancel(first.key);
    tus.uploads[1].fail("POST", 400);
    const gone = store.reopened(first.key);
    const reopened = store.reopened(second.key);
    const settled = store.settled(third.key);
    dismiss(store, first.key);
    expect(await gone).toBe(false);
    store.cancel(third.key);
    dismiss(store, second.key);
    expect(await reopened).toBe(false);
    expect(await settled).toMatchObject({ key: third.key, phase: "canceled" });
  });

  it("runs a destination follow-up once without resending the file or blocking a newly queued upload", () => {
    const batch = store.enqueue([{ file: file("photo") }], {
      ...target,
      destination: { endpoint: "/api/v1/photos/uploads", metadata: { libraryId: "library:mine" } },
    });
    const [photo] = store.getSnapshot().uploads;
    tus.uploads[0].options.onSuccess();
    const redo = vi.fn(() => store.enqueue([{ file: file("next") }], target));
    store.refuse(photo.key, { code: "photos_unavailable", message: "" }, "相册服务暂时不可用", false, redo);
    store.resumeBatch(batch);
    store.resumeBatch(batch);
    expect(redo).toHaveBeenCalledOnce();
    expect(phases()).toEqual(["completed", "running"]);
    expect(tus.uploads.map((upload) => upload.file.name)).toEqual(["photo", "next"]);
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
    void dismiss(store, a.key);
    void dismiss(store, b.key);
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

  it("removes an upload that just completed although the last list still shows it running", async () => {
    listed = [transfer({ id: "upload-a", direction: "upload", state: "running", finishedAt: undefined })];
    store.enqueue([{ file: file("a.jpg") }], target);
    tus.uploads[0].created("upload-a");
    await store.refresh();
    tus.uploads[0].options.onSuccess();
    listed = [];
    await dismiss(store, store.getSnapshot().uploads[0].key);
    expect(calls).toContainEqual({ path: "/api/v1/transfers/upload-a", method: "DELETE" });
    expect(store.getSnapshot().uploads).toEqual([]);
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
    const result = reattach(store, [file("x.mov", 10, 1), file("y.mov", 10, 99), file("z.mov", 10, 1)]);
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
    ["an uncertain save", 422, "upload_result_unknown"],
    ["an uncertain save, from an older NAS", 423, "upload_result_unknown"],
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
    dismiss(store, key);
    expect(store.getSnapshot().uploads).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("lets later files upload while the NAS saves the ones it has", async () => {
    store.enqueue(
      ["a", "b", "c", "d", "e", "f", "g"].map((name) => ({ file: file(`${name}.mov`) })),
      target,
    );
    expect(tus.uploads).toHaveLength(3);
    for (const [index, upload] of tus.uploads.slice(0, 3).entries()) {
      upload.created(`upload-${index}`);
      upload.options.onProgress(10);
      // Asking again at once would keep the place in the queue.
      expect(upload.fail("PATCH", 423, "upload_receipt_pending")).toBe(false);
    }
    const sent = () => tus.uploads.slice(3).map((upload) => upload.file.name);
    expect(sent()).toEqual(["d.mov", "e.mov", "f.mov"]);
    expect(phases()).toEqual(["queued", "queued", "queued", "running", "running", "running", "queued"]);

    // The three are asked about beside the files being sent, again and again.
    for (let round = 0; round < 3; round += 1) {
      const before = tus.uploads.length;
      await vi.advanceTimersByTimeAsync(5000);
      const asked = tus.uploads.slice(before);
      expect(asked.map((upload) => upload.url)).toEqual([0, 1, 2].map((index) => `/api/v1/uploads/upload-${index}`));
      for (const upload of asked) expect(upload.fail("HEAD", 423)).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(5000);
    void tus.uploads.at(-3)!.complete();
    expect(phases()).toEqual(["completed", "running", "running", "running", "running", "running", "queued"]);
    void tus.uploads[3].complete();
    expect(phases()).toEqual(["completed", "running", "running", "completed", "running", "running", "running"]);
  });

  it("stops sending files when too many wait to be saved", async () => {
    store.enqueue(
      Array.from({ length: 20 }, (_, index) => ({ file: file(`${index}.mov`) })),
      target,
    );
    for (let index = 0; index < tus.uploads.length; index += 1) {
      tus.uploads[index].created(`upload-${index}`);
      tus.uploads[index].options.onProgress(10);
      tus.uploads[index].fail("PATCH", 423, "upload_receipt_pending");
    }
    expect(tus.uploads).toHaveLength(15);
    // Once one is saved, the next is sent.
    await vi.advanceTimersByTimeAsync(5000);
    expect(tus.uploads).toHaveLength(30);
    void tus.uploads[15].complete();
    expect(tus.uploads.slice(30).map((upload) => upload.file.name)).toEqual(["15.mov"]);
  });

  it("gives a file that still has bytes to send a place again", async () => {
    store.enqueue(
      ["a", "b", "c", "d", "e"].map((name) => ({ file: file(`${name}.mov`) })),
      target,
    );
    tus.uploads[0].created("upload-a");
    tus.uploads[0].options.onProgress(10);
    tus.uploads[0].fail("PATCH", 423, "ERR_UPLOAD_LOCKED");
    expect(tus.uploads.at(-1)!.file.name).toBe("d.mov");
    await vi.advanceTimersByTimeAsync(5000);
    // The NAS answers for the address, so the rest is sent there.
    const again = tus.uploads.at(-1)!;
    expect(again.url).toBe("/api/v1/uploads/upload-a");
    again.options.onUploadUrlAvailable();
    void tus.uploads[1].complete();
    expect(phases()).toEqual(["running", "completed", "running", "running", "queued"]);
  });

  it("keeps the place of a file the NAS has not received in full", async () => {
    store.enqueue(
      ["a", "b", "c", "d"].map((name) => ({ file: file(`${name}.mov`) })),
      target,
    );
    tus.uploads[0].created("upload-a");
    tus.uploads[0].options.onProgress(4);
    expect(tus.uploads[0].fail("PATCH", 423, "ERR_UPLOAD_LOCKED")).toBe(true);
    expect(tus.uploads).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(5000);
    expect(tus.uploads.slice(3).map((upload) => upload.file.name)).toEqual(["a.mov"]);
  });

  it("settles a cancellation whose file was saved but is not listed yet", async () => {
    await store.refresh();
    listed = [transfer({ id: "upload-a", direction: "upload", state: "running", finishedAt: undefined })];
    store.enqueue([{ file: file("a.mov") }], target);
    tus.uploads[0].created("upload-a");
    tus.uploads[0].options.onProgress(10);
    server.use(
      http.post("/api/v1/transfers/{transferId}/cancel", ({ response }) =>
        response.untyped(HttpResponse.json(apiError("upload_receipt_pending"), { status: 423 })),
      ),
    );
    store.cancel(store.getSnapshot().uploads[0].key);
    expect(phases()).toEqual(["canceling"]);
    listed = [
      transfer({ id: "upload-a", direction: "upload", state: "completed", entryId: undefined, savedName: "a (1).mov" }),
    ];
    await vi.waitFor(() => expect(store.getSnapshot().uploads[0].cancelUnconfirmed).toBe("unknown"));
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(phases()).toEqual(["completed"]));
    expect(store.getSnapshot().uploads[0]).toMatchObject({ savedName: "a (1).mov", cancelUnconfirmed: undefined });
  });

  it("reads the list again soon after a change when an older read answers in between", async () => {
    await store.refresh();
    const older = deferred<Transfer[]>();
    const started = transfer({ id: "download-new", state: "pending", finishedAt: undefined, contentUrl: undefined });
    const create = vi.spyOn(transferAPI, "createDownload").mockResolvedValue(started);
    const list = vi
      .spyOn(transferAPI, "listTransfers")
      .mockReturnValueOnce(older.promise)
      .mockResolvedValue([transfer({ id: "download-new" })]);
    try {
      const reading = store.refresh();
      await store.download(["file:a"]);
      expect(store.getSnapshot().server).toEqual([started]);
      // Sent before the download began; its reply must not erase the new ticket.
      older.resolve([]);
      await reading;
      expect(store.getSnapshot().server).toEqual([started]);
      await vi.advanceTimersByTimeAsync(500);
      expect(list).toHaveBeenCalledTimes(2);
      expect(store.getSnapshot().server).toMatchObject([{ id: "download-new", state: "completed" }]);
      // One read answers the change; the usual cadence follows.
      await vi.advanceTimersByTimeAsync(5000);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      older.resolve([]);
      list.mockRestore();
      create.mockRestore();
    }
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

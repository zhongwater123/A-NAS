import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { transfersHandlers } from "../test/handlers/transfers";
import { server } from "../test/server";
import { TransferStore, type UploadTarget } from "./store";

const target: UploadTarget = { spaceId: "shared", spaceKind: "shared", parentId: "", folders: [] };
let store: TransferStore;
const start = vi.fn();
class Upload {
  constructor(private file: File) {}
  start() {
    start(this.file.name);
  }
  abort() {}
}
function queue(...names: string[]) {
  store.enqueue(
    names.map((name) => ({ file: new File([], name) })),
    target,
  );
}

beforeEach(() => {
  start.mockClear();
  server.use(...transfersHandlers().handlers);
  store = new TransferStore();
  store.attach("alice");
});
afterEach(() => {
  store.reset();
  vi.doUnmock("tus-js-client");
});

it("loads on demand and schedules the current queue, including empty files canceled before creation", async () => {
  const gate = deferred();
  const load = vi.fn(async () => {
    await gate.promise;
    return { Upload };
  });
  vi.doMock("tus-js-client", load);
  await store.refresh();
  expect(load).not.toHaveBeenCalled();
  queue("canceled", "paused", "a");
  await waitFor(() => expect(load).toHaveBeenCalledOnce());
  const [cancel, pause] = store.getSnapshot().uploads;
  store.cancel(cancel.key);
  store.pause(pause.key);
  queue("b", "c", "d");
  expect(start).not.toHaveBeenCalled();
  gate.resolve();
  await waitFor(() => expect(start.mock.calls).toEqual([["a"], ["b"], ["c"]]));
  expect(store.getSnapshot().uploads.map((item) => item.phase)).toEqual([
    "canceled",
    "paused",
    "running",
    "running",
    "running",
    "queued",
  ]);
});

it("never sends the previous member's files after an account switch during loading", async () => {
  const gate = deferred();
  vi.doMock("tus-js-client", async () => {
    await gate.promise;
    return { Upload };
  });
  queue("alice");
  store.attach("bob");
  queue("bob");
  gate.resolve();
  await waitFor(() => expect(start.mock.calls).toEqual([["bob"]]));
});

it("allows an explicit retry after a chunk failure without reviving other files", async () => {
  vi.doMock("tus-js-client", () => {
    throw new Error("offline");
  });
  queue("one", "two");
  await waitFor(() => expect(store.getSnapshot().uploads.map((item) => item.phase)).toEqual(["failed", "failed"]));
  const [one] = store.getSnapshot().uploads;
  expect(one.error?.code).toBe("upload_engine_unavailable");
  vi.doMock("tus-js-client", () => ({ Upload }));
  store.retry(one.key);
  await waitFor(() => expect(start.mock.calls).toEqual([["one"]]));
});

it("keeps a file its destination holds back queued when the chunk fails, and sends it once released", async () => {
  vi.doMock("tus-js-client", () => {
    throw new Error("offline");
  });
  let allowed = false;
  const held = { ...target, destination: { endpoint: "/held", metadata: {}, mayStart: () => allowed } };
  store.enqueue([{ file: new File([], "held") }], held as UploadTarget);
  queue("free");
  await waitFor(() => expect(store.getSnapshot().uploads.map((item) => item.phase)).toEqual(["queued", "failed"]));
  vi.doMock("tus-js-client", () => ({ Upload }));
  allowed = true;
  store.reconsiderQueue();
  await waitFor(() => expect(start.mock.calls).toEqual([["held"]]));
});

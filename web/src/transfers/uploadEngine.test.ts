import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { transfersHandlers } from "../test/handlers/transfers";
import { server } from "../test/server";
import { TransferStore, type UploadTarget } from "./store";

const target: UploadTarget = { spaceId: "shared", spaceKind: "shared", parentId: "", folders: [] };
const start = vi.fn();
class Upload {
  constructor(private file: File) {}
  start() {
    start(this.file.name);
  }
  abort() {}
}
const started = () => start.mock.calls.flat();
let store: TransferStore;
const queue = (names: string[], to = target) =>
  store.enqueue(
    names.map((name) => ({ file: new File([], name) })),
    to,
  );
const phases = () => store.getSnapshot().uploads.map(({ phase }) => phase);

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

it("loads the upload client with the first file, and sends what is then queued for the member then signed in", async () => {
  const loaded = deferred();
  const load = vi.fn(async () => {
    await loaded.promise;
    return { Upload };
  });
  vi.doMock("tus-js-client", load);
  await store.refresh();
  expect(load).not.toHaveBeenCalled();
  queue(["alice's"]);
  store.attach("bob");
  queue(["canceled", "paused", "a"]);
  const [cancel, pause] = store.getSnapshot().uploads;
  store.cancel(cancel.key);
  store.pause(pause.key);
  queue(["b", "c", "d"]);
  loaded.resolve();
  await waitFor(() => expect(started()).toEqual(["a", "b", "c"]));
  expect(phases()).toEqual(["canceled", "paused", "running", "running", "running", "queued"]);
});

it("fails the files it could not load the client for, and sends one again when asked, or once its turn comes", async () => {
  vi.doMock("tus-js-client", () => {
    throw new Error("offline");
  });
  let allowed = false;
  queue(["one", "two"]);
  queue(["held"], { ...target, destination: { endpoint: "/held", metadata: {}, mayStart: () => allowed } });
  await waitFor(() => expect(phases()).toEqual(["failed", "failed", "queued"]));
  const [one] = store.getSnapshot().uploads;
  expect(one.error?.code).toBe("upload_engine_unavailable");
  vi.doMock("tus-js-client", () => ({ Upload }));
  store.retry(one.key);
  await waitFor(() => expect(started()).toEqual(["one"]));
  allowed = true;
  store.reconsiderQueue();
  expect(started()).toEqual(["one", "held"]);
});

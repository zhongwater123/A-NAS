import { waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { transfersHandlers } from "../test/handlers/transfers";
import { server } from "../test/server";
import { TransferStore } from "./store";

// Node resolves the server entry by default. Run the installed browser client.
vi.mock("tus-js-client", () =>
  vi.importActual<typeof import("tus-js-client")>("tus-js-client/lib.esm/browser/index.js"),
);
// The saved-address rules load with the first upload that needs them. Here
// that load fails, as offline or once a new release removed the old chunk.
vi.mock("./savedAddresses", () => {
  throw new Error("the chunk is gone");
});

const endpoint = "/api/v1/photos/uploads";
const tus = { "Tus-Resumable": "1.0.0" };
const metadata = { libraryId: "mine" };
const content = "x".repeat(10);
const savedKey = `tus::${JSON.stringify(["user:alice", endpoint, metadata, "work:a", "a.mov", content.length, 1])}::1`;
const target = {
  spaceId: "",
  spaceKind: "private" as const,
  parentId: "",
  folders: [],
  destination: { endpoint, metadata, resumeKey: "work:a" },
};

let store: TransferStore;
const unhandled: unknown[] = [];
const collect = (reason: unknown) => unhandled.push(reason);
beforeEach(() => {
  localStorage.clear();
  unhandled.length = 0;
  process.on("unhandledRejection", collect);
  store = new TransferStore();
  store.attach("user:alice");
});
afterEach(() => {
  store.reset();
  process.off("unhandledRejection", collect);
});

// Without its saved addresses the upload goes on as a new one, through a
// pause too, and leaves the address an earlier page saved for a later one.
it("sends the file when the saved-address rules cannot load, and keeps what was saved", async () => {
  localStorage.setItem(
    savedKey,
    JSON.stringify({
      size: content.length,
      metadata: {},
      creationTime: new Date(2026, 0, 1).toString(),
      uploadUrl: `${endpoint}/up-old`,
    }),
  );
  const requests: string[] = [];
  const held = deferred();
  let first = true;
  server.use(
    ...transfersHandlers().handlers,
    http.post(`*${endpoint}`, () => {
      requests.push("POST up-1");
      return new HttpResponse(null, { status: 201, headers: { ...tus, Location: `${endpoint}/up-1` } });
    }),
    http.head(`*${endpoint}/:id`, ({ params }) => {
      requests.push(`HEAD ${params.id}`);
      return new HttpResponse(null, { status: 200, headers: { ...tus, "Upload-Offset": "4", "Upload-Length": "10" } });
    }),
    http.patch(`*${endpoint}/:id`, async ({ params, request }) => {
      const offset = request.headers.get("Upload-Offset");
      requests.push(`PATCH ${params.id} @${offset}`);
      if (first) {
        first = false;
        await held.promise;
        return new HttpResponse(null, { status: 204, headers: { ...tus, "Upload-Offset": "4" } });
      }
      return new HttpResponse(null, { status: 204, headers: { ...tus, "Upload-Offset": "10" } });
    }),
  );
  store.enqueue([{ file: new File([content], "a.mov", { lastModified: 1 }) }], target);
  await waitFor(() => expect(requests).toEqual(["POST up-1", "PATCH up-1 @0"]));
  const key = store.getSnapshot().uploads[0].key;
  store.pause(key);
  held.resolve();
  store.resume(key);
  await waitFor(() => expect(store.getSnapshot().uploads[0].phase).toBe("completed"));
  expect(requests.slice(2)).toEqual(["HEAD up-1", "PATCH up-1 @4"]);
  expect(localStorage.getItem(savedKey)).toContain(`${endpoint}/up-old`);
  // Every failed load was answered.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(unhandled).toEqual([]);
});

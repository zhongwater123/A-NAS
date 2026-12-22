import { waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { transfersHandlers } from "../test/handlers/transfers";
import { server } from "../test/server";
import type { TransferStore as Store } from "./store";

// Node resolves the server entry by default. Run the installed browser client.
vi.mock("tus-js-client", () =>
  vi.importActual<typeof import("tus-js-client")>("tus-js-client/lib.esm/browser/index.js"),
);
// The saved-address rules load with the first upload that needs them; each
// test holds that load open until it lets it go.
let loading: ReturnType<typeof deferred<void>>;
vi.mock("./savedAddresses", async (original) => {
  await loading.promise;
  return original();
});

const endpoint = "/api/v1/photos/uploads";
const tus = { "Tus-Resumable": "1.0.0" };
const metadata = { libraryId: "mine" };
const content = "x".repeat(10);
const fingerprint = (name: string) =>
  JSON.stringify(["user:alice", endpoint, metadata, "work:a", name, content.length, 1]);
const preset = (name: string, id: string, key = id) =>
  localStorage.setItem(
    `tus::${fingerprint(name)}::${key}`,
    JSON.stringify({
      size: content.length,
      metadata: {},
      creationTime: new Date(2026, 0, 1).toString(),
      uploadUrl: `${endpoint}/${id}`,
    }),
  );
const saved = () =>
  Object.keys(localStorage)
    .filter((key) => key.startsWith("tus::"))
    .map((key) => (JSON.parse(localStorage.getItem(key)!) as { uploadUrl: string }).uploadUrl)
    .sort();
const target = {
  spaceId: "",
  spaceKind: "private" as const,
  parentId: "",
  folders: [],
  destination: { endpoint, metadata, resumeKey: "work:a" },
};
const file = (name = "a.mov") => new File([content], name, { lastModified: 1 });

// nas answers tus as photosapi does: each saved upload received four bytes.
function nas() {
  const requests: string[] = [];
  let created = 0;
  server.use(
    ...transfersHandlers().handlers,
    http.post(`*${endpoint}`, () => {
      created += 1;
      requests.push(`POST up-${created}`);
      return new HttpResponse(null, { status: 201, headers: { ...tus, Location: `${endpoint}/up-${created}` } });
    }),
    http.head(`*${endpoint}/:id`, ({ params }) => {
      requests.push(`HEAD ${params.id}`);
      return new HttpResponse(null, { status: 200, headers: { ...tus, "Upload-Offset": "4", "Upload-Length": "10" } });
    }),
    http.patch(`*${endpoint}/:id`, ({ params, request }) => {
      requests.push(`PATCH ${params.id} @${request.headers.get("Upload-Offset")}`);
      return new HttpResponse(null, { status: 204, headers: { ...tus, "Upload-Offset": "10" } });
    }),
  );
  return requests;
}

// What the queue does while the rules are still loading takes effect then:
// nothing it stopped takes a saved upload or sends a request once they load.
describe("an upload whose saved-address rules are still loading", () => {
  let store: Store;
  beforeEach(async () => {
    vi.resetModules();
    loading = deferred();
    localStorage.clear();
    const { TransferStore } = await import("./store");
    store = new TransferStore();
    store.attach("user:alice");
  });
  afterEach(() => {
    loading.resolve();
    store.reset();
  });
  const upload = (index = 0) => store.getSnapshot().uploads[index];
  // settle lets the load and every step after it run.
  const settle = async () => {
    loading.resolve();
    await new Promise((resolve) => setTimeout(resolve, 100));
  };

  it("resumes its saved upload once after a pause", async () => {
    preset("a.mov", "up-old");
    const requests = nas();
    store.enqueue([{ file: file() }], target);
    store.pause(upload().key);
    store.resume(upload().key);
    loading.resolve();
    await waitFor(() => expect(upload().phase).toBe("completed"));
    expect(requests).toEqual(["HEAD up-old", "PATCH up-old @4"]);
  });

  it("sends nothing once canceled, and leaves the saved upload", async () => {
    preset("a.mov", "up-old");
    const requests = nas();
    store.enqueue([{ file: file() }], target);
    store.cancel(upload().key);
    await settle();
    expect(requests).toEqual([]);
    expect(upload().phase).toBe("canceled");
    expect(upload().transferId).toBeUndefined();
    expect(saved()).toEqual([`${endpoint}/up-old`]);
  });

  it("sends nothing once detached", async () => {
    preset("a.mov", "up-old");
    const requests = nas();
    store.enqueue([{ file: file() }], target);
    store.detach(upload().key);
    await settle();
    expect(requests).toEqual([]);
    expect(store.getSnapshot().uploads).toEqual([]);
    expect(saved()).toEqual([`${endpoint}/up-old`]);
  });

  it("sends nothing once the member signed out, nor for the next member", async () => {
    preset("a.mov", "up-old");
    const requests = nas();
    store.enqueue([{ file: file() }], target);
    store.reset();
    store.attach("user:bob");
    await settle();
    expect(requests).toEqual([]);
    expect(saved()).toEqual([`${endpoint}/up-old`]);
  });

  it("gives two tasks of the same file a saved upload each", async () => {
    preset("a.mov", "up-one");
    preset("a.mov", "up-two");
    const requests = nas();
    store.enqueue([{ file: file() }, { file: file() }], target);
    loading.resolve();
    await waitFor(() => expect([upload(0).phase, upload(1).phase]).toEqual(["completed", "completed"]));
    expect([upload(0).transferId, upload(1).transferId].sort()).toEqual(["up-one", "up-two"]);
    expect(requests.filter((request) => request.startsWith("POST"))).toEqual([]);
  });
});

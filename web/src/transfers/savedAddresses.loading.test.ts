import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { endpoint, photoFile, photoNas, presetUpload, resumableTarget, savedPaths } from "../test/savedUploads";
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
    presetUpload("up-old");
    const { requests } = photoNas({ offsets: { "up-old": 4 } });
    store.enqueue([{ file: photoFile() }], resumableTarget());
    store.pause(upload().key);
    store.resume(upload().key);
    loading.resolve();
    await waitFor(() => expect(upload().phase).toBe("completed"));
    expect(requests).toEqual(["HEAD up-old", "PATCH up-old @4"]);
  });

  it("sends nothing once canceled, and leaves the saved upload", async () => {
    presetUpload("up-old");
    const { requests } = photoNas({ offsets: { "up-old": 4 } });
    store.enqueue([{ file: photoFile() }], resumableTarget());
    store.cancel(upload().key);
    await settle();
    expect(requests).toEqual([]);
    expect(upload().phase).toBe("canceled");
    expect(upload().transferId).toBeUndefined();
    expect(savedPaths()).toEqual([`${endpoint}/up-old`]);
  });

  it("sends nothing once detached", async () => {
    presetUpload("up-old");
    const { requests } = photoNas({ offsets: { "up-old": 4 } });
    store.enqueue([{ file: photoFile() }], resumableTarget());
    store.detach(upload().key);
    await settle();
    expect(requests).toEqual([]);
    expect(store.getSnapshot().uploads).toEqual([]);
    expect(savedPaths()).toEqual([`${endpoint}/up-old`]);
  });

  it("sends nothing once the member signed out, nor for the next member", async () => {
    presetUpload("up-old");
    const { requests } = photoNas({ offsets: { "up-old": 4 } });
    store.enqueue([{ file: photoFile() }], resumableTarget());
    store.reset();
    store.attach("user:bob");
    await settle();
    expect(requests).toEqual([]);
    expect(savedPaths()).toEqual([`${endpoint}/up-old`]);
  });

  it("gives two tasks of the same file a saved upload each", async () => {
    presetUpload("up-one");
    presetUpload("up-two");
    const { requests } = photoNas({ offsets: { "up-one": 4, "up-two": 4 } });
    store.enqueue([{ file: photoFile() }, { file: photoFile() }], resumableTarget());
    loading.resolve();
    await waitFor(() => expect([upload(0).phase, upload(1).phase]).toEqual(["completed", "completed"]));
    expect([upload(0).transferId, upload(1).transferId].sort()).toEqual(["up-one", "up-two"]);
    expect(requests.filter((request) => request.startsWith("POST"))).toEqual([]);
  });
});

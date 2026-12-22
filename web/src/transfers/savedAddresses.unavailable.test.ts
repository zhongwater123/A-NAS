import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { endpoint, photoFile, photoNas, presetUpload, resumableTarget, savedPaths } from "../test/savedUploads";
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
  presetUpload("up-old");
  const held = deferred();
  let first = true;
  const { requests } = photoNas({
    offsets: { "up-old": 4 },
    patch: async () => {
      if (!first) return undefined;
      first = false;
      await held.promise;
      return 4;
    },
  });
  store.enqueue([{ file: photoFile() }], resumableTarget());
  await waitFor(() => expect(requests).toEqual(["POST up-1", "PATCH up-1 @0"]));
  const key = store.getSnapshot().uploads[0].key;
  store.pause(key);
  held.resolve();
  store.resume(key);
  await waitFor(() => expect(store.getSnapshot().uploads[0].phase).toBe("completed"));
  expect(requests.slice(2)).toEqual(["HEAD up-1", "PATCH up-1 @4"]);
  expect(savedPaths()).toEqual([`${endpoint}/up-old`]);
  // Every failed load was answered.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(unhandled).toEqual([]);
});

import { waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";

import { transfersHandlers } from "../test/handlers/transfers";
import { server } from "../test/server";
import { TransferStore } from "./store";

// Node resolves the server entry by default. Run the installed browser client.
vi.mock("tus-js-client", () =>
  vi.importActual<typeof import("tus-js-client")>("tus-js-client/lib.esm/browser/index.js"),
);

// Exercise tus-js-client itself: on a failed HEAD it can fall back to POST
// internally, before the queue sees an error.
it("does not replay a committed upload after a lost PATCH reply and history removal in another tab", async () => {
  const store = new TransferStore();
  const requests: string[] = [];
  server.use(
    ...transfersHandlers().handlers,
    http.post("*/api/v1/uploads", () => {
      requests.push("POST");
      return new HttpResponse(null, {
        status: 201,
        headers: { Location: "/api/v1/uploads/u-1", "Tus-Resumable": "1.0.0" },
      });
    }),
    http.patch("*/api/v1/uploads/u-1", () => {
      requests.push("PATCH");
      return new HttpResponse(null, { status: 503 });
    }),
    http.head("*/api/v1/uploads/u-1", () => {
      requests.push("HEAD");
      return new HttpResponse(null, { status: 404 });
    }),
  );
  try {
    store.attach("user:alice");
    store.enqueue([{ file: new File(["hello"], "a.txt") }], {
      spaceId: "space:shared",
      spaceKind: "shared",
      parentId: "",
      folders: [],
    });
    await waitFor(() => expect(store.getSnapshot().uploads[0]?.phase).toBe("failed"));
    expect(requests).toEqual(["POST", "PATCH", "HEAD"]);
    expect(store.getSnapshot().uploads[0]).toMatchObject({
      phase: "failed",
      error: { code: "upload_history_missing" },
    });
  } finally {
    store.reset();
  }
});

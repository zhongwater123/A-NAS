import { waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { Upload } from "tus-js-client";
import { expect, it, vi } from "vitest";

import pendingCreation from "../../../internal/httpapi/testdata/tus-empty-creation-pending.json";
import { setWriteGate } from "../api/client";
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

it("sends only the current attempt after a batch pause and resume during tus preparation", async () => {
  const store = new TransferStore();
  const requests: string[] = [];
  server.use(
    ...transfersHandlers().handlers,
    http.post("*/api/v1/uploads", () => {
      requests.push("POST");
      return new HttpResponse(null, {
        status: 201,
        headers: { Location: "/api/v1/uploads/current", "Tus-Resumable": "1.0.0" },
      });
    }),
    http.patch("*/api/v1/uploads/current", () => {
      requests.push("PATCH");
      return new HttpResponse(null, { status: 204, headers: { "Upload-Offset": "5", "Tus-Resumable": "1.0.0" } });
    }),
  );
  try {
    store.attach("user:alice");
    const batch = store.enqueue([{ file: new File(["hello"], "a.txt") }], {
      spaceId: "space:shared",
      spaceKind: "shared",
      parentId: "",
      folders: [],
    });
    store.pauseBatch(batch);
    store.resumeBatch(batch);
    await waitFor(() => expect(store.getSnapshot().uploads[0].phase).toBe("completed"));
    expect(requests).toEqual(["POST", "PATCH"]);
  } finally {
    store.reset();
  }
});

// An upload is a write like any other, though tus-js-client sends it and not
// the API client: one that a step of VNAS starts waits for the member.
it.each([
  { answer: "does not allow", allowed: false },
  { answer: "allows", allowed: true },
])("asks before it creates an upload, and the member $answer it", async ({ allowed }) => {
  const store = new TransferStore();
  const asked: string[] = [];
  const requests: string[] = [];
  const release = setWriteGate(async (method, path) => {
    asked.push(`${method} ${path}`);
    // Nothing may have gone out while the question is open.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toEqual([]);
    return allowed;
  });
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
      return new HttpResponse(null, { status: 204, headers: { "Upload-Offset": "5", "Tus-Resumable": "1.0.0" } });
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
    if (allowed) {
      await waitFor(() => expect(requests).toEqual(["POST", "PATCH"]));
    } else {
      await waitFor(() => expect(store.getSnapshot().uploads[0]?.phase).toBe("failed"));
      expect(store.getSnapshot().uploads[0]).toMatchObject({ error: { code: "not_allowed_for_vnas" } });
      expect(requests).toEqual([]);
    }
    // Asked once, about creating it; its parts follow from that.
    expect(asked).toEqual(["POST /api/v1/uploads"]);
  } finally {
    release();
    store.reset();
  }
});

it.each(["legacy", "current"] as const)("does not resend an uncertain empty creation (%s)", async (client) => {
  const store = new TransferStore();
  const requests: string[] = [];
  server.use(
    ...transfersHandlers().handlers,
    http.post("*/api/v1/uploads", ({ request }) => {
      requests.push(request.headers.get("Upload-Length") ?? "missing");
      return new HttpResponse(pendingCreation.body, {
        status: pendingCreation.status,
        headers: pendingCreation.headers,
      });
    }),
  );
  const file = new File([], "empty.txt");
  try {
    if (client === "legacy") {
      // Old store treats an initial 422 as invalid, while 423 is busy.
      const ended = new Promise<Error>((resolve) =>
        new Upload(file, {
          endpoint: "/api/v1/uploads",
          storeFingerprintForResuming: false,
          retryDelays: [0, 1],
          onShouldRetry: (error) => error.originalResponse?.getStatus() === 423,
          onError: resolve,
        }).start(),
      );
      expect(await ended).toBeInstanceOf(Error);
    } else {
      store.attach("user:alice");
      store.enqueue([{ file }], { spaceId: "space:shared", spaceKind: "shared", parentId: "", folders: [] });
      await waitFor(() =>
        expect(store.getSnapshot().uploads[0]).toMatchObject({
          phase: "failed",
          error: { code: "upload_creation_unconfirmed" },
        }),
      );
    }
    expect(requests).toEqual(["0"]);
  } finally {
    store.reset();
  }
});

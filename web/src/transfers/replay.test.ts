import { waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { Upload } from "tus-js-client";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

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
  const store = new TransferStore(Upload);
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

// A browser reports a changed, moved or unplugged local file as it reports a
// lost connection, and the queue used to stop every upload and try it again
// for as long as the page was open.
it("fails only the upload whose local file can no longer be read", async () => {
  const store = new TransferStore();
  const requests: string[] = [];
  server.use(
    ...transfersHandlers().handlers,
    http.post("*/api/v1/uploads", ({ request }) => {
      const id = atob(/filename ([^,]+)/.exec(request.headers.get("Upload-Metadata") ?? "")![1]);
      requests.push(`POST ${id}`);
      return new HttpResponse(null, {
        status: 201,
        headers: { Location: `/api/v1/uploads/${id}`, "Tus-Resumable": "1.0.0" },
      });
    }),
    http.patch("*/api/v1/uploads/:id", ({ params }) => {
      requests.push(`PATCH ${String(params.id)}`);
      return new HttpResponse(null, { status: 204, headers: { "Upload-Offset": "5", "Tus-Resumable": "1.0.0" } });
    }),
  );
  const gone = new File(["hello"], "gone.mov");
  gone.slice = (...range) => {
    const part = File.prototype.slice.apply(gone, range);
    part.arrayBuffer = () => Promise.reject(new DOMException("The file changed.", "NotReadableError"));
    return part;
  };
  try {
    store.attach("user:alice");
    store.enqueue([{ file: gone }, { file: new File(["hello"], "kept.mov") }], {
      spaceId: "space:shared",
      spaceKind: "shared",
      parentId: "",
      folders: [],
    });
    await waitFor(() =>
      expect(store.getSnapshot().uploads.map((upload) => upload.phase)).toEqual(["failed", "completed"]),
    );
    expect(store.getSnapshot().uploads[0].error?.code).toBe("file_unreadable");
    expect(store.getSnapshot().holds).toEqual([]);
    expect(requests.toSorted()).toEqual(["PATCH kept.mov", "POST gone.mov", "POST kept.mov"]);
  } finally {
    store.reset();
  }
});

it("sends only the current attempt after a batch pause and resume during tus preparation", async () => {
  const store = new TransferStore(Upload);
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
  const store = new TransferStore(Upload);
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
  const store = new TransferStore(Upload);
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

// A photo upload an app can resume after reload keeps its tus address in
// localStorage. Canceling terminates the upload but does not forget that
// address, so an explicit retry looks it up again; the NAS's answer to it
// decides what the retry does.
describe("retrying a canceled photo upload saved for resuming", () => {
  const endpoint = "/api/v1/photos/uploads";
  const destination = {
    endpoint,
    metadata: { libraryId: "mine" },
    resumeKey: "work:a",
    retainResumeUntilProcessed: true,
  };
  const target = { spaceId: "", spaceKind: "private" as const, parentId: "", folders: [], destination };
  const saved = () =>
    Object.keys(localStorage)
      .filter((key) => key.startsWith("tus::"))
      .map((key) => {
        const { uploadUrl } = JSON.parse(localStorage.getItem(key)!) as { uploadUrl: string };
        return new URL(uploadUrl, window.location.href).pathname;
      });

  beforeEach(() => localStorage.clear());

  // retryCanceled cancels up-1 while its first part is on the way, then
  // retries it, and returns what was asked of the NAS after the cancel. The
  // NAS answers as photosapi does: a termination that applies drops up-1, so
  // its HEAD is 404 (tusd's ErrNotFound); one still pending leaves the four
  // bytes that arrived.
  async function retryCanceled(termination: "applies" | "pending") {
    const requests: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let created = 0;
    let terminated = false;
    const tus = { "Tus-Resumable": "1.0.0" };
    server.use(
      ...transfersHandlers().handlers,
      http.post(`*${endpoint}`, () => {
        created += 1;
        requests.push(`POST up-${created}`);
        return new HttpResponse(null, { status: 201, headers: { ...tus, Location: `${endpoint}/up-${created}` } });
      }),
      http.patch(`*${endpoint}/:id`, async ({ params, request }) => {
        const offset = request.headers.get("Upload-Offset");
        requests.push(`PATCH ${params.id} @${offset}`);
        if (params.id === "up-1" && offset === "0") {
          await held;
          return new HttpResponse(null, { status: 503 });
        }
        return new HttpResponse(null, { status: 204, headers: { ...tus, "Upload-Offset": "10" } });
      }),
      http.delete(`*${endpoint}/:id`, async ({ params }) => {
        requests.push(`DELETE ${params.id}`);
        if (termination === "pending") await held;
        else terminated = true;
        return new HttpResponse(null, { status: 204, headers: tus });
      }),
      http.head(`*${endpoint}/:id`, ({ params }) => {
        requests.push(`HEAD ${params.id}`);
        if (terminated) return new HttpResponse(null, { status: 404, headers: tus });
        return new HttpResponse(null, {
          status: 200,
          headers: { ...tus, "Upload-Offset": "4", "Upload-Length": "10" },
        });
      }),
    );
    const store = new TransferStore(Upload);
    onTestFinished(() => {
      release();
      store.reset();
    });
    store.attach("user:alice");
    store.enqueue([{ file: new File(["x".repeat(10)], "a.mov", { lastModified: 1 }) }], target);
    await waitFor(() => expect(requests).toEqual(["POST up-1", "PATCH up-1 @0"]));
    const [task] = store.getSnapshot().uploads;
    store.cancel(task.key);
    await waitFor(() => expect(requests).toContain("DELETE up-1"));
    expect(store.getSnapshot().uploads[0]).toMatchObject({ phase: "canceled" });
    // The address stays saved: what the retry finds.
    expect(saved()).toEqual([`${endpoint}/up-1`]);
    requests.length = 0;
    store.retry(task.key);
    await waitFor(() => expect(store.getSnapshot().uploads[0]?.phase).toBe("completed"));
    // Let the held requests end, so the test does not wait on them.
    release();
    return { upload: store.getSnapshot().uploads[0], requests };
  }

  it("starts over at once when the NAS dropped the upload", async () => {
    const { upload, requests } = await retryCanceled("applies");
    // tus-js-client forgets an address its HEAD finds gone; the queue then
    // creates a new upload, in the same retry.
    expect(requests).toEqual(["HEAD up-1", "POST up-2", "PATCH up-2 @0"]);
    expect(upload).toMatchObject({ transferId: "up-2", transferred: 10 });
    expect(saved()).toEqual([`${endpoint}/up-2`]);
  });

  it("finishes the same upload when its termination has not reached the NAS", async () => {
    const { upload, requests } = await retryCanceled("pending");
    // The NAS still holds the file's first bytes for the same destination;
    // the retry sends the rest of the same file instead of failing.
    expect(requests).toEqual(["HEAD up-1", "PATCH up-1 @4"]);
    expect(upload).toMatchObject({ transferId: "up-1", transferred: 10 });
    expect(upload.restarted).toBeFalsy();
  });
});

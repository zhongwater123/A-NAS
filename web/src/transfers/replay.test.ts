import { waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { Upload } from "tus-js-client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import pendingCreation from "../../../internal/httpapi/testdata/tus-empty-creation-pending.json";
import { setWriteGate } from "../api/client";
import { deferred } from "../test/deferred";
import { transfersHandlers } from "../test/handlers/transfers";
import { endpoint, photoFile, photoNas, presetUpload, resumableTarget, savedPaths, tus } from "../test/savedUploads";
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

// A photo upload an app can resume after reload keeps its tus address in
// localStorage. Canceling terminates the upload and forgets that address at
// once: tus-js-client retries the termination for seconds, so a retry that
// resumed the same address could finish it and then lose it to a late DELETE.
// A retry therefore always sends the file again as a new upload.
describe("retrying a canceled photo upload saved for resuming", () => {
  const destination = {
    endpoint,
    metadata: { libraryId: "mine" },
    resumeKey: "work:a",
    retainResumeUntilProcessed: true,
  };
  const target = { spaceId: "", spaceKind: "private" as const, parentId: "", folders: [], destination };

  beforeEach(() => localStorage.clear());

  const cancels = {
    alone: (store: TransferStore) => store.cancel(store.getSnapshot().uploads[0].key),
    "with its batch": (store: TransferStore) => store.cancelBatch(store.getSnapshot().uploads[0].batch),
  };

  // retryCanceled cancels up-1 while its first part is on the way, then
  // retries it, and returns what was asked of the NAS after the cancel. The
  // NAS answers as photosapi does: a termination that applies drops up-1, so
  // its HEAD is 404 (tusd's ErrNotFound); one still pending leaves the four
  // bytes that arrived.
  async function retryCanceled(termination: "applies" | "pending", cancel: keyof typeof cancels) {
    const requests: string[] = [];
    const held = deferred();
    let created = 0;
    let terminated = false;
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
          await held.promise;
          return new HttpResponse(null, { status: 503 });
        }
        return new HttpResponse(null, { status: 204, headers: { ...tus, "Upload-Offset": "10" } });
      }),
      http.delete(`*${endpoint}/:id`, async ({ params }) => {
        requests.push(`DELETE ${params.id}`);
        if (termination === "pending") await held.promise;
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
    const store = new TransferStore();
    onTestFinished(() => {
      held.resolve();
      store.reset();
    });
    store.attach("user:alice");
    store.enqueue([{ file: new File(["x".repeat(10)], "a.mov", { lastModified: 1 }) }], target);
    await waitFor(() => expect(requests).toEqual(["POST up-1", "PATCH up-1 @0"]));
    const [task] = store.getSnapshot().uploads;
    cancels[cancel](store);
    await waitFor(() => expect(requests).toContain("DELETE up-1"));
    expect(store.getSnapshot().uploads[0]).toMatchObject({ phase: "canceled" });
    // The address is forgotten with the cancel, before its DELETE is answered.
    expect(savedPaths()).toEqual([]);
    requests.length = 0;
    store.retry(task.key);
    await waitFor(() => expect(store.getSnapshot().uploads[0]?.phase).toBe("completed"));
    // Let the held requests end: a late DELETE of up-1 is answered now.
    held.resolve();
    return { upload: store.getSnapshot().uploads[0], requests };
  }

  it.each([
    { cancel: "alone", termination: "applies" },
    { cancel: "alone", termination: "pending" },
    { cancel: "with its batch", termination: "applies" },
    { cancel: "with its batch", termination: "pending" },
  ] as const)(
    "sends the file again as a new upload, canceled $cancel, when the termination $termination",
    async ({ cancel, termination }) => {
      const { upload, requests } = await retryCanceled(termination, cancel);
      // Whether or not the NAS has dropped up-1 yet, the retry never touches it.
      expect(requests).toEqual(["POST up-2", "PATCH up-2 @0"]);
      expect(upload).toMatchObject({ transferId: "up-2", transferred: 10 });
      // Only the new upload is saved, until the app has processed it.
      expect(savedPaths()).toEqual([`${endpoint}/up-2`]);
    },
  );
});

// Saved addresses of uploads a destination may resume after reload. The rules
// they follow are written above SavedAddresses in savedAddresses.ts.
describe("saved addresses of resumable destination uploads", () => {
  let store: TransferStore;
  beforeEach(() => {
    localStorage.clear();
    store = new TransferStore();
    store.attach("user:alice");
  });
  afterEach(() => store.reset());
  const upload = (index = 0) => store.getSnapshot().uploads[index];

  it("saves one address however often the upload pauses, and forgets it once sent", async () => {
    const held = deferred();
    let first = true;
    const { requests } = photoNas({
      patch: async () => {
        if (!first) return undefined;
        first = false;
        await held.promise;
        return 4;
      },
    });
    store.enqueue([{ file: photoFile() }], resumableTarget());
    await waitFor(() => expect(requests).toEqual(["POST up-1", "PATCH up-1 @0"]));
    await waitFor(() => expect(savedPaths()).toEqual([`${endpoint}/up-1`]));
    store.pause(upload().key);
    held.resolve();
    store.resume(upload().key);
    await waitFor(() => expect(upload().phase).toBe("completed"));
    expect(requests.slice(2)).toEqual(["HEAD up-1", "PATCH up-1 @4"]);
    await waitFor(() => expect(savedPaths()).toEqual([]));

    // The same file sent again is a new upload, not the finished one found again.
    requests.length = 0;
    store.enqueue([{ file: photoFile() }], resumableTarget());
    await waitFor(() => expect(upload(1).phase).toBe("completed"));
    expect(requests).toEqual(["POST up-2", "PATCH up-2 @0"]);
  });

  it("tries the newest saved address first and the next one when it is gone", async () => {
    // localStorage keeps no order, and an earlier build could save one upload
    // twice: the gone address is the newer one here.
    presetUpload("up-old", new Date(2026, 0, 1).toString(), "1");
    presetUpload("up-old", new Date(2026, 0, 1).toString(), "2");
    presetUpload("up-gone", new Date(2026, 0, 2).toString(), "3");
    const { requests } = photoNas({ offsets: { "up-old": 4 } });
    store.enqueue([{ file: photoFile() }], resumableTarget({ retainResumeUntilProcessed: true }));
    await waitFor(() => expect(upload().phase).toBe("completed"));
    expect(requests).toEqual(["HEAD up-gone", "HEAD up-old", "PATCH up-old @4"]);
    expect(upload()).toMatchObject({ transferId: "up-old" });
    // The gone address is dropped; the kept upload has one entry left.
    expect(savedPaths()).toEqual([`${endpoint}/up-old`, `${endpoint}/up-old`]);
    await upload().forgetResume?.();
    expect(savedPaths()).toEqual([]);
  });

  it("still tries the next saved address when the one it resumed is gone after a pause", async () => {
    presetUpload("up-old", new Date(2026, 0, 1).toString(), "1");
    presetUpload("up-new", new Date(2026, 0, 2).toString(), "2");
    const held = deferred();
    let first = true;
    const { requests, offsets } = photoNas({
      offsets: { "up-old": 4, "up-new": 2 },
      patch: async () => {
        if (!first) return undefined;
        first = false;
        await held.promise;
        return 6;
      },
    });
    store.enqueue([{ file: photoFile() }], resumableTarget());
    await waitFor(() => expect(requests).toEqual(["HEAD up-new", "PATCH up-new @2"]));
    store.pause(upload().key);
    held.resolve();
    await waitFor(() => expect(offsets["up-new"]).toBe(6));
    delete offsets["up-new"]; // The destination drops it while the task waits.
    store.resume(upload().key);
    await waitFor(() => expect(upload().phase).toBe("completed"));
    expect(requests.slice(2)).toEqual(["HEAD up-new", "HEAD up-old", "PATCH up-old @4"]);
    expect(upload()).toMatchObject({ transferId: "up-old" });
  });

  it("sends a refused file again from the start", async () => {
    const { requests } = photoNas();
    store.enqueue([{ file: photoFile() }], resumableTarget({ retainResumeUntilProcessed: true }));
    await waitFor(() => expect(upload().phase).toBe("completed"));
    // The app could not use the file and did not forget its address itself.
    store.refuse(upload().key, { code: "unreadable", message: "" }, "无法读取", false);
    requests.length = 0;
    store.retry(upload().key);
    await waitFor(() => expect(upload().phase).toBe("completed"));
    expect(requests).toEqual(["POST up-2", "PATCH up-2 @0"]);
    expect(upload()).toMatchObject({ transferId: "up-2" });
  });

  it.each([
    { status: 401, phase: "waiting" },
    { status: 403, phase: "failed" },
  ])("keeps a saved address its HEAD answers $status to", async ({ status, phase }) => {
    presetUpload("up-1", new Date(2026, 0, 1).toString());
    const { requests } = photoNas({ offsets: { "up-1": 4 }, head: () => status });
    store.enqueue([{ file: photoFile() }], resumableTarget());
    await waitFor(() => expect(upload().phase).toBe(phase));
    expect(requests).toEqual(["HEAD up-1"]);
    expect(savedPaths()).toEqual([`${endpoint}/up-1`]);
  });

  it("does not let two tasks of the same file resume one upload", async () => {
    presetUpload("up-old", new Date(2026, 0, 1).toString());
    const { requests } = photoNas({ offsets: { "up-old": 4 } });
    // The same photo in two folders: same name, size and modification time.
    store.enqueue([{ file: photoFile() }, { file: photoFile() }], resumableTarget());
    await waitFor(() =>
      expect(store.getSnapshot().uploads.map((item) => item.phase)).toEqual(["completed", "completed"]),
    );
    expect(
      store
        .getSnapshot()
        .uploads.map((item) => item.transferId)
        .sort(),
    ).toEqual(["up-1", "up-old"]);
    expect(requests.filter((request) => request.startsWith("HEAD"))).toEqual(["HEAD up-old"]);
  });

  it("goes back to the queue when its destination takes the slot back, and then resumes the same upload", async () => {
    let allowed = true;
    const { requests } = photoNas({
      patch: async (_id, offset) => {
        if (offset !== 0) return undefined;
        allowed = false; // The app gives the slot to another project meanwhile.
        return 4;
      },
    });
    store.enqueue(
      [{ file: photoFile() }],
      resumableTarget({ mayStart: () => allowed, retainResumeUntilProcessed: true }),
    );
    await waitFor(() => expect(upload().phase).toBe("queued"));
    expect(requests).toEqual(["POST up-1", "PATCH up-1 @0"]);
    expect(upload()).toMatchObject({ transferId: "up-1" });
    allowed = true;
    store.reconsiderQueue();
    await waitFor(() => expect(upload().phase).toBe("completed"));
    expect(requests.slice(2)).toEqual(["HEAD up-1", "PATCH up-1 @4"]);
    expect(savedPaths()).toEqual([`${endpoint}/up-1`]);
  });
});

import { describe, expect, it, vi } from "vitest";

import { http, server } from "../../test/server";
import { type LocalUpload, transferStore } from "../../transfers/store";
import { messages } from "../ui/messages";
import { heldUpload, photoAlbum, watchConfirmedUploadBytes } from "./album";

const at = "2026-11-01T00:00:00Z";

describe("Venus's photo library", () => {
  it("counts confirmed bytes ahead of Venus, retaining offsets across resume and completed transfers", () => {
    const ahead = { key: "ahead", phase: "running", transferred: 90, confirmed: 10, target: {} } as LocalUpload;
    const own = {
      key: "own",
      phase: "queued",
      transferred: 0,
      target: { destination: { resumeKey: "work" } },
    } as LocalUpload;
    const later = { key: "later", phase: "running", transferred: 100, confirmed: 100, target: {} } as LocalUpload;
    let uploads = [ahead, own, later];
    let changed = () => {};
    const stop = vi.fn();
    const count = watchConfirmedUploadBytes("work", {
      getSnapshot: () => ({ uploads }),
      subscribe: (listener) => {
        changed = listener;
        return stop;
      },
    });
    expect(count.total()).toBe(10);
    ahead.confirmed = 80;
    changed();
    expect(count.total()).toBe(80);
    uploads = [own, later];
    own.confirmed = 20;
    changed();
    own.confirmed = 5;
    changed();
    expect(count.total()).toBe(100);
    own.confirmed = 25;
    changed();
    expect(count.total()).toBe(105);
    count.stop();
    expect(stop).toHaveBeenCalled();
  });

  it("asks the member's own library which files it has, by name, size and modification time", async () => {
    let asked: { libraryId: string; files: unknown } | undefined;
    server.use(
      http.get("/api/v1/photos/libraries", ({ response }) =>
        response(200).json({
          items: [
            { id: "library:shared", kind: "shared", createdAt: at },
            { id: "library:bob", kind: "private", createdAt: at, viewing: { grantId: "g", expiresAt: at } },
            { id: "library:alice", kind: "private", createdAt: at },
          ],
        }),
      ),
      http.post("/api/v1/photos/libraries/{libraryId}/asset-matches", async ({ params, request, response }) => {
        asked = { libraryId: params.libraryId, files: ((await request.json()) as { files: unknown }).files };
        return response(200).json({ items: [{ assetId: "photo:a" }, {}] });
      }),
    );
    const files = [new File(["a"], "a.mov", { lastModified: 1 }), new File(["bb"], "b.mov", { lastModified: 2 })];
    expect(await photoAlbum.known(files)).toEqual(["photo:a", undefined]);
    expect(asked).toEqual({
      libraryId: "library:alice",
      files: [
        { name: "a.mov", size: 1, lastModified: 1 },
        { name: "b.mov", size: 2, lastModified: 2 },
      ],
    });
  });

  it("says what holds back the files it queued, and nothing of others", async () => {
    server.use(
      http.get("/api/v1/photos/libraries", ({ response }) =>
        response(200).json({ items: [{ id: "library:alice", kind: "private", createdAt: at }] }),
      ),
    );
    const file = new File(["a"], "held.mov", { lastModified: 1 });
    const other = new File(["b"], "other.mov", { lastModified: 1 });
    // The queue stands in: it takes the batch and lists its upload.
    const upload = { key: "u-held", batch: "b-held", file, phase: "queued" } as Record<string, unknown>;
    const real = transferStore.getSnapshot();
    vi.spyOn(transferStore, "enqueue").mockReturnValue("b-held");
    vi.spyOn(transferStore, "settled").mockReturnValue(new Promise(() => undefined));
    vi.spyOn(transferStore, "getSnapshot").mockImplementation(() => ({ ...real, uploads: [upload] }) as never);
    try {
      // The stand-in queue never settles it.
      photoAlbum.upload([file]);
      upload.phase = "paused";
      await vi.waitFor(() => expect(heldUpload([file])).toBe("paused"));
      Object.assign(upload, { phase: "waiting", hold: "space" });
      expect(heldUpload([file])).toBe("space");
      Object.assign(upload, { phase: "running", hold: undefined });
      expect(heldUpload([file])).toBeUndefined();
      expect(heldUpload([other])).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
      photoAlbum.cancel([file]);
    }
  });

  it("releases its retained tus URL after the album returns the asset", async () => {
    let queried = false;
    let returnAsset!: () => void;
    const result = new Promise<void>((resolve) => {
      returnAsset = resolve;
    });
    server.use(
      http.get("/api/v1/photos/libraries", ({ response }) =>
        response(200).json({ items: [{ id: "library:alice", kind: "private", createdAt: at }] }),
      ),
      http.get("/api/v1/photos/uploads/{uploadId}", async ({ params, response }) => {
        queried = true;
        await result;
        return response(200).json({
          id: params.uploadId,
          state: "done",
          offset: 1,
          size: 1,
          reused: false,
          assetId: "photo:done",
        });
      }),
    );
    const file = new File(["a"], "a.mov", { lastModified: 1 });
    const forgetResume = vi.fn().mockResolvedValue(undefined);
    const upload = { key: "u-done", batch: "b-done", file, phase: "completed", transferId: "uploaded", forgetResume };
    const real = transferStore.getSnapshot();
    const enqueue = vi.spyOn(transferStore, "enqueue").mockReturnValue(upload.batch);
    vi.spyOn(transferStore, "settled").mockResolvedValue(upload as never);
    vi.spyOn(transferStore, "getSnapshot").mockImplementation(() => ({ ...real, uploads: [upload] }) as never);
    try {
      const [sent] = photoAlbum.upload([file], { resumeKey: "work:test", mayStart: () => true });
      await vi.waitFor(() => expect(queried).toBe(true));
      expect(enqueue.mock.calls[0][1].destination?.retainResumeUntilProcessed).toBe(true);
      expect(forgetResume).not.toHaveBeenCalled();
      returnAsset();
      await expect(sent).resolves.toBe("photo:done");
      expect(forgetResume).toHaveBeenCalledTimes(1);
    } finally {
      returnAsset();
      vi.restoreAllMocks();
    }
  });

  it("does not queue a file canceled while the library is asked for", async () => {
    server.use(
      http.get("/api/v1/photos/libraries", ({ response }) =>
        response(200).json({ items: [{ id: "library:alice", kind: "private", createdAt: at }] }),
      ),
    );
    const file = new File(["a"], "a.mov", { lastModified: 1 });
    const [sent] = photoAlbum.upload([file]);
    photoAlbum.cancel([file]);
    await expect(sent).rejects.toThrow(messages.uploadCanceled);
    expect(transferStore.getSnapshot().uploads.some((upload) => upload.file === file)).toBe(false);
  });
});

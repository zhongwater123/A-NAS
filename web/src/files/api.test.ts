import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { restoreEntry } from "../backup/api";
import { restoreCopy } from "../backup/restoreCopy";
import { restores } from "../test/handlers/backup";
import { entry, filesHandlers, fileWrites, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { trashHandlers, trashItem } from "../test/handlers/trash";
import { apiError, http, server } from "../test/server";
import { restoreTrash } from "../trash/api";
import { listEntries } from "./api";
import { onRestored, onTrashed } from "./changes";
import { copyFile, deleteFile, moveFile } from "./mutationReceipts";

const source = entry("source.bin", { spaceId: ownSpace.id });

it("lists folders first, in the file manager's name order", async () => {
  // A file listed first, and 文档 before 旅行照片 by code point; by pinyin it
  // comes after. compareNames has its own tests for numbers and case.
  server.use(...filesHandlers({ entries: [entry("a.txt"), folder("文档"), folder("旅行照片")] }));
  expect((await listEntries(sharedSpace.id)).map((item) => item.name)).toEqual(["旅行照片", "文档", "a.txt"]);
});

describe("file write receipts", () => {
  const unanswered = { code: "malformed_response" };
  const target = entry("destination.bin", { id: "file:placed", spaceId: sharedSpace.id, parentId: "folder:target" });

  it.each([
    { change: "wrong folder", body: { ...target, parentId: "folder:other" } },
    { change: "wrong identity", body: { ...target, id: source.id } },
    { change: "wrong target space", body: { ...target, spaceId: ownSpace.id } },
    { change: "wrong target name", body: { ...target, name: "other.bin" } },
    { change: "invalid date", body: { ...target, modifiedAt: "not-a-date" } },
    { change: "wrong kind", body: { ...target, kind: "directory" } },
  ])("cannot confirm a copy with $change", async ({ body }) => {
    server.use(
      http.post("/api/v1/files/{fileId}/copies", ({ response }) =>
        response.untyped(HttpResponse.json(body, { status: 201 })),
      ),
    );
    await expect(copyFile(source, "folder:target", "destination.bin", sharedSpace.id)).rejects.toMatchObject(
      unanswered,
    );
  });

  it("accepts an omitted or empty root parent, but requires the original ID for a same-space move", async () => {
    const placed = { ...source, name: "renamed.bin" };
    let after = placed;
    server.use(http.patch("/api/v1/files/{fileId}", ({ response }) => response(200).json(after)));
    await expect(moveFile(source, "", placed.name)).resolves.toEqual(placed);
    after = { ...placed, parentId: "" };
    await expect(moveFile(source, "", placed.name)).resolves.toEqual(after);
    after = { ...placed, id: "file:different" };
    await expect(moveFile(source, "", placed.name)).rejects.toMatchObject(unanswered);
  });

  it("requires the trash entry of the selected file, under its current name and folder", async () => {
    const item = trashItem(source.name, { entryId: source.id, spaceId: source.spaceId, originalPath: "文档" });
    let after = { ...item, entryId: "file:other" };
    server.use(http.delete("/api/v1/files/{fileId}", ({ response }) => response(200).json(after)));
    await expect(deleteFile(source)).rejects.toMatchObject(unanswered);
    // Another member renamed the file or its folder after the listing.
    after = { ...item, name: "改过名.bin", originalPath: "另一处" };
    await expect(deleteFile(source)).resolves.toEqual(after);
  });
});

describe("what other windows hear about files", () => {
  const trashed = vi.fn();
  const restored = vi.fn();
  let stops: Array<() => void> = [];
  beforeEach(() => {
    stops = [onTrashed(trashed), onRestored(restored)];
  });
  afterEach(() => {
    stops.forEach((stop) => stop());
    vi.clearAllMocks();
  });

  it("hears a file that went to the recycle bin, once it did", async () => {
    server.use(
      http.delete("/api/v1/files/{fileId}", ({ response }) => response(403).json(apiError("forbidden")), {
        once: true,
      }),
      ...fileWrites([source]).handlers,
    );
    await expect(deleteFile(source)).rejects.toMatchObject({ status: 403 });
    expect(trashed).not.toHaveBeenCalled();
    await deleteFile(source);
    expect(trashed).toHaveBeenCalledTimes(1);
  });

  it("hears a move into another space, whose original goes to the recycle bin, and no other move", async () => {
    server.use(
      http.patch("/api/v1/files/{fileId}", async ({ params, request, response }) => {
        const { name, spaceId = source.spaceId, parentId } = await request.json();
        // The server gives what arrives in another space a new ID.
        const id = spaceId === sharedSpace.id ? "file:copy" : params.fileId;
        return response(200).json(entry(name, { id, spaceId, parentId }));
      }),
    );
    await moveFile(source, "folder:x", source.name, ownSpace.id);
    expect(trashed).not.toHaveBeenCalled();
    await moveFile(source, "", source.name, sharedSpace.id);
    expect(trashed).toHaveBeenCalledTimes(1);
  });

  it("hears which space got files back from the recycle bin and from snapshots", async () => {
    const item = trashItem("a.txt", { spaceId: ownSpace.id });
    server.use(
      ...trashHandlers(() => [item]).handlers,
      ...restores(({ entryId, body }) =>
        entryId ? entry(body.name, body.replace ? { id: "file:restored-version" } : {}) : folder(body.name),
      ).handlers,
    );
    const shared = { spaceId: sharedSpace.id, parentId: "" };
    const snapshotId = "snapshot:1";
    await restoreTrash(item, item.name, "ask");
    await restoreCopy({ snapshotId, entryId: "entry:a" }, { ...shared, name: "a (恢复).txt", kind: "file" });
    await restoreCopy({ snapshotId }, { ...shared, name: "快照", kind: "directory" });
    expect(restored.mock.calls).toEqual([[ownSpace.id], [sharedSpace.id], [sharedSpace.id]]);
    expect(trashed).not.toHaveBeenCalled();
    // The file a version takes the place of goes to the recycle bin.
    await restoreEntry(snapshotId, "entry:a", "", "a.txt", { previousFileId: item.entryId, spaceId: sharedSpace.id });
    expect(restored).toHaveBeenCalledTimes(4);
    expect(trashed).toHaveBeenCalledTimes(1);
  });
});

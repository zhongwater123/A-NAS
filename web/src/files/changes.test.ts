import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { restoreEntry } from "../backup/api";
import { restoreCopy } from "../backup/restoreCopy";
import { restores } from "../test/handlers/backup";
import { entry, fileWrites, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { trashHandlers, trashItem } from "../test/handlers/trash";
import { apiError, http, server } from "../test/server";
import { restoreTrash } from "../trash/api";
import { onRestored, onTrashed } from "./changes";
import { deleteFile, moveFile } from "./mutationReceipts";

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

describe("what other windows hear about files", () => {
  it("hears a file that went to the recycle bin, once it did", async () => {
    const source = entry("a.txt", { id: "file:a" });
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
    expect(restored).not.toHaveBeenCalled();
  });

  it("hears a move into another space, whose original goes to the recycle bin, and no other move", async () => {
    const source = entry("a.txt", { id: "file:a", spaceId: ownSpace.id });
    server.use(
      http.patch("/api/v1/files/{fileId}", async ({ params, request, response }) => {
        const { name, spaceId = source.spaceId, parentId } = await request.json();
        // The server gives what arrives in another space a new ID.
        const id = spaceId === sharedSpace.id ? "file:copy" : params.fileId;
        return response(200).json(entry(name, { id, spaceId, parentId }));
      }),
    );
    await moveFile(source, "", "b.txt");
    await moveFile(source, "folder:x", "a.txt", ownSpace.id);
    expect(trashed).not.toHaveBeenCalled();
    await moveFile(source, "", "a.txt", sharedSpace.id);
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
    await restoreTrash(item, item.name, "ask");
    expect(restored).toHaveBeenLastCalledWith(ownSpace.id);
    await restoreCopy(
      { snapshotId: "snapshot:1", entryId: "entry:a" },
      { spaceId: sharedSpace.id, parentId: "", name: "a (恢复).txt", kind: "file" },
    );
    expect(restored).toHaveBeenLastCalledWith(sharedSpace.id);
    await restoreCopy(
      { snapshotId: "snapshot:1" },
      { spaceId: sharedSpace.id, parentId: "", name: "快照", kind: "directory" },
    );
    expect(restored).toHaveBeenCalledTimes(3);
    expect(trashed).not.toHaveBeenCalled();
    // The file a version takes the place of goes to the recycle bin.
    await restoreEntry("snapshot:1", "entry:a", "", "a.txt", { previousFileId: item.entryId, spaceId: sharedSpace.id });
    expect(restored).toHaveBeenCalledTimes(4);
    expect(trashed).toHaveBeenCalledTimes(1);
  });
});

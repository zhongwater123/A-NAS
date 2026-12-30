import { client } from "../api/client";
import { receipt } from "../api/receipt";
import type { FileEntry, TrashItem } from "../api.generated";
import { validateFileEntry } from "../file-entry.validators.generated";
import { validateTrashItem } from "../trash-item.validators.generated";
import { announceTrashed } from "./changes";

// The writes of 文件管理, apart from ./api so that what only browses folders
// does not load their validators. A reply that does not name the item that was
// asked for is no proof that the write took effect.

function placedAt(source: FileEntry, spaceId: string, parentId: string, name: string, newID: boolean) {
  return (placed: FileEntry | undefined) =>
    placed !== undefined &&
    validateFileEntry(placed) &&
    placed.id.trim() !== "" &&
    (newID ? placed.id !== source.id : placed.id === source.id) &&
    placed.spaceId === spaceId &&
    (placed.parentId ?? "") === parentId &&
    placed.name === name &&
    placed.kind === source.kind;
}

export async function moveFile(source: FileEntry, parentId: string, name: string, spaceId?: string) {
  const target = spaceId ?? source.spaceId;
  const crossSpace = target !== source.spaceId;
  const moved = await receipt(
    client.PATCH("/api/v1/files/{fileId}", {
      params: { path: { fileId: source.id } },
      body: { spaceId, parentId, name },
    }),
    200,
    placedAt(source, target, parentId, name, crossSpace),
  );
  // A confirmed cross-space move also recycled the original.
  if (crossSpace) announceTrashed();
  return moved;
}

export function copyFile(source: FileEntry, parentId: string, name: string, spaceId?: string) {
  return receipt(
    client.POST("/api/v1/files/{fileId}/copies", {
      params: { path: { fileId: source.id } },
      body: { spaceId, parentId, name },
    }),
    201,
    placedAt(source, spaceId ?? source.spaceId, parentId, name, true),
  );
}

// The receipt names the item by its ID. Its name and folder are the NAS's
// current ones: another member may have renamed them since the listing.
export async function deleteFile(source: FileEntry) {
  const item = await receipt(
    client.DELETE("/api/v1/files/{fileId}", { params: { path: { fileId: source.id } } }),
    200,
    (trashed: TrashItem | undefined) =>
      trashed !== undefined &&
      validateTrashItem(trashed) &&
      trashed.id.trim() !== "" &&
      trashed.entryId === source.id &&
      trashed.spaceId === source.spaceId &&
      trashed.kind === source.kind &&
      trashed.deletedBy.trim() !== "",
  );
  announceTrashed();
  return item;
}

import { APIError, client, failure, normalizeAPIError } from "../api/client";
import type { FileEntry, TrashItem } from "../api.generated";
import { validateFileEntry } from "../file-entry.validators.generated";
import { validateTrashItem } from "../trash-item.validators.generated";
import { announceTrashed } from "./changes";

// The writes of 文件管理, apart from ./api so that what only browses folders
// does not load their validators.

// A nominally successful response is not proof that this write finished.
// Keep its HTTP status while reading the body: a broken body after success
// headers is not the same as a connection lost before any response.
async function receipt<T>(
  pending: Promise<{ response: Response; error?: unknown }>,
  status: 200 | 201,
  matches: (data: unknown) => data is T,
): Promise<T> {
  const { response, error } = await pending.catch((caught: unknown) => {
    throw normalizeAPIError(caught);
  });
  if (!response.ok) throw failure(response.status, error);
  const unconfirmed = () => new APIError(response.status, "file_receipt_unconfirmed");
  if (response.status !== status) {
    void response.body?.cancel().catch(() => undefined);
    throw unconfirmed();
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    // These writes do not supply an abort signal. Even AbortError here
    // follows received success headers, so the write stays unconfirmed.
    throw unconfirmed();
  }
  if (!matches(body)) throw unconfirmed();
  return body;
}

function placedAt(source: FileEntry, spaceId: string, parentId: string, name: string, newID: boolean) {
  return (body: unknown): body is FileEntry => {
    if (!validateFileEntry(body)) return false;
    const placed = body as FileEntry;
    return (
      placed.id.trim() !== "" &&
      (newID ? placed.id !== source.id : placed.id === source.id) &&
      placed.spaceId === spaceId &&
      (placed.parentId ?? "") === parentId &&
      placed.name === name &&
      placed.kind === source.kind
    );
  };
}

export async function moveFile(source: FileEntry, parentId: string, name: string, spaceId?: string) {
  const target = spaceId ?? source.spaceId;
  const crossSpace = target !== source.spaceId;
  const moved = await receipt(
    client.PATCH("/api/v1/files/{fileId}", {
      params: { path: { fileId: source.id } },
      body: { spaceId, parentId, name },
      parseAs: "stream",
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
      parseAs: "stream",
    }),
    201,
    placedAt(source, spaceId ?? source.spaceId, parentId, name, true),
  );
}

// The receipt names the item by its ID. Its name and folder are the NAS's
// current ones: another member may have renamed them since the listing.
export async function deleteFile(source: FileEntry) {
  const item = await receipt(
    client.DELETE("/api/v1/files/{fileId}", {
      params: { path: { fileId: source.id } },
      parseAs: "stream",
    }),
    200,
    (body): body is TrashItem => {
      if (!validateTrashItem(body)) return false;
      const trashed = body as TrashItem;
      return (
        trashed.id.trim() !== "" &&
        trashed.entryId === source.id &&
        trashed.spaceId === source.spaceId &&
        trashed.kind === source.kind &&
        trashed.deletedBy.trim() !== ""
      );
    },
  );
  announceTrashed();
  return item;
}

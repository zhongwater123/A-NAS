import { APIError, call } from "../api/client";
import { validatePhotoAsset } from "../photos.validators.generated";
import { type PhotoAsset, postAlbumAsset, postAssetTag } from "./api";

export const undoRemoveFromAlbum = (albumId: string, removed: PhotoAsset) =>
  confirmUndoReceipt(postAlbumAsset(albumId, removed.id), removed);
export const undoRemovePhotoTag = (name: string, removed: PhotoAsset) =>
  confirmUndoReceipt(postAssetTag(removed.id, name), removed);

// Undo can only confirm the original asset. A successful-looking response
// without that complete receipt does not tell us whether the write happened.
// The generated validators leave formats to the server (validators.mjs), so
// the import time is checked here: ajv-formats would turn formats on for all
// of them and need a run-time import in their chunk.
const receiptDateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
function confirmUndoReceipt(pending: Parameters<typeof call<PhotoAsset>>[0], removed: PhotoAsset) {
  return call(
    pending.then((result) => {
      const { data, response } = result;
      if (!response.ok) return result;
      if (
        response.status === 200 &&
        data?.id === removed.id &&
        data.libraryId === removed.libraryId &&
        validatePhotoAsset(data) &&
        receiptDateTime.test(data.importedAt) &&
        Number.isFinite(Date.parse(data.importedAt))
      ) {
        return result;
      }
      throw new APIError(response.status, "malformed_response");
    }),
  );
}

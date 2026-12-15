import { APIError, call } from "../api/client";
import { validatePhotoAsset } from "../photos.validators.generated";
import { type PhotoAsset, postAlbumAsset, postAssetTag } from "./api";

export const undoRemoveFromAlbum = (albumId: string, removed: PhotoAsset) =>
  confirmUndoReceipt(postAlbumAsset(albumId, removed.id), removed, (photo) =>
    photo.albums?.some((album) => album.id === albumId),
  );
export const undoRemovePhotoTag = (name: string, removed: PhotoAsset) =>
  confirmUndoReceipt(postAssetTag(removed.id, name), removed, (photo) => photo.tags?.includes(name));

// Undo can only confirm the original asset. A successful-looking response
// without that complete receipt does not tell us whether the write happened.
// The generated validator leaves formats to the server (validators.mjs). The
// import time never changes, so the photo put back has the one it had.
function confirmUndoReceipt(
  pending: Parameters<typeof call<PhotoAsset>>[0],
  removed: PhotoAsset,
  inGroup: (photo: PhotoAsset) => boolean | undefined,
) {
  return call(
    pending.then((result) => {
      const { data, response } = result;
      if (!response.ok) return result;
      if (
        response.status === 200 &&
        data?.id === removed.id &&
        data.libraryId === removed.libraryId &&
        data.importedAt === removed.importedAt &&
        validatePhotoAsset(data) &&
        !data.trash &&
        inGroup(data)
      ) {
        return result;
      }
      throw new APIError(response.status, "malformed_response");
    }),
  );
}

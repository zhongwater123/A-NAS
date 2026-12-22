import { APIError, call, client } from "../../api/client";
import type { FileEntry } from "../../api.generated";
import type { LocalFile } from "./client";

// Register a reference, never fetch the original. A mixed-version server
// without this operation must fail here, before a local draft is created.
export async function referenceNasVideo(entry: FileEntry, signal: AbortSignal) {
  const { name, sizeBytes: size, modifiedAt } = entry;
  const video = await call(
    client.POST("/api/v1/photos/nas-videos", {
      body: { entryId: entry.id, name, size, modifiedAt },
      signal,
    }),
  );
  if (!video?.assetId || !(video.duration > 0) || !(video.width > 0) || !(video.height > 0))
    throw new APIError(200, "malformed_response");
  const file = {
    nasAssetId: video.assetId,
    name,
    size,
    modifiedAt,
    read: true,
    duration: video.duration,
    width: video.width,
    height: video.height,
  } satisfies LocalFile;
  return { file, thumbnail: video.thumbnail, entry };
}

import { APIError, client, failure } from "../../api/client";
import type { FileEntry } from "../../api.generated";

// Request the exact file the member selected, using the same download route
// and permissions as the file manager. The NAS serves Last-Modified at second
// precision. A replacement or a truncated download must not enter the draft.
export async function readNasVideo(entry: FileEntry, signal: AbortSignal, onBytes: (bytes: number) => void) {
  const modified = new Date(entry.modifiedAt);
  const { response, error } = await client.GET("/api/v1/files/{fileId}/content", {
    params: { path: { fileId: entry.id } },
    headers: { "If-Unmodified-Since": modified.toUTCString() },
    parseAs: "stream",
    cache: "no-store",
    signal,
  });
  if (response.status === 412) throw new APIError(412, "source_changed");
  if (!response.ok) throw failure(response.status, error);
  if (!response.body) throw new APIError(409, "source_changed");

  // Let the browser back the blob, rather than collecting chunks in JS.
  let received = 0;
  const stream = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > entry.sizeBytes) throw new APIError(409, "source_changed");
        onBytes(received);
        controller.enqueue(chunk);
      },
    }),
    { signal },
  );
  const body = await new Response(stream).blob();
  if (body.size !== entry.sizeBytes) throw new APIError(409, "source_changed");
  return new File([body], entry.name, {
    type: /\.mov$/i.test(entry.name) ? "video/quicktime" : "video/mp4",
    lastModified: modified.getTime(),
  });
}

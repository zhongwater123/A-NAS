import { APIError, call, client } from "../api/client";
import type { FileSearchMatch } from "../api.generated";
import { compareEntries } from "../lib/fileNames";
import { decodeText } from "../lib/textEncoding";

export const listSpaces = async (signal?: AbortSignal) => (await call(client.GET("/api/v1/spaces", { signal }))).items;
// listEntries lists a folder in 文件管理's order. The server sorts names by
// code point, which put 文档 before 旅行照片 in every folder picker.
export const listEntries = async (spaceId: string, parentId = "", signal?: AbortSignal) =>
  (
    await call(
      client.GET("/api/v1/spaces/{spaceId}/entries", { signal, params: { path: { spaceId }, query: { parentId } } }),
    )
  ).items.sort(compareEntries);
export type { FileSearchMatch };
// searchFiles finds files and folders by name in every space the member sees.
export const searchFiles = (q: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/files/search", { params: { query: { q } }, signal }));
export const createDirectory = (spaceId: string, parentId: string, name: string) =>
  call(
    client.POST("/api/v1/spaces/{spaceId}/directories", { params: { path: { spaceId } }, body: { parentId, name } }),
  );
export const unconfirmedFileReceipt = (caught: unknown) =>
  caught instanceof APIError &&
  caught.status >= 200 &&
  caught.status < 300 &&
  caught.code === "file_receipt_unconfirmed";

export const fileDownloadURL = (fileId: string) => `/api/v1/files/${encodeURIComponent(fileId)}/content`;
export const fileRenderedPreviewURL = (fileId: string, size: "thumbnail" | "preview") =>
  `/api/v1/files/${encodeURIComponent(fileId)}/preview?size=${size}`;
export const filePreviewURL = (fileId: string) => `${fileDownloadURL(fileId)}?disposition=inline`;
// A preview shows the complete text or nothing. The listing size can be out
// of date. Return null for bodies that exceed maxBytes, not a text prefix.
export async function readFileTextPreview(
  fileId: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ content?: string } | null> {
  const { data, response } = await client.GET("/api/v1/files/{fileId}/content", {
    params: { path: { fileId } },
    parseAs: "stream",
    signal,
  });
  if (!response.ok || response.status === 206) {
    // We did not request a range. Do not present a partial response as a file.
    void data?.cancel().catch(() => undefined);
    throw new APIError(response.status, "preview_failed", "无法读取文件预览");
  }
  if (!data) return { content: "" };

  const encoding = response.headers.get("Content-Encoding")?.toLowerCase();
  const length = response.headers.get("Content-Length");
  if ((!encoding || encoding === "identity") && length && /^\d+$/.test(length) && Number(length) > maxBytes) {
    void data.cancel().catch(() => undefined);
    return null;
  }

  const reader = data.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        // Decode once, after enforcing the limit even for chunked responses.
        const body = new Uint8Array(bytes);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { content: decodeText(body.buffer) };
      }
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        // Report the limit without waiting for the transport to finish closing.
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

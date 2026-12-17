import { APIError, call, client } from "../api/client";
import { compareEntries } from "../lib/fileNames";
import { announceTrashed } from "./changes";

export const listSpaces = async (signal?: AbortSignal) => (await call(client.GET("/api/v1/spaces", { signal }))).items;
// listEntries lists a folder in 文件管理's order. The server sorts names by
// code point, which put 文档 before 旅行照片 in every folder picker.
export const listEntries = async (spaceId: string, parentId = "", signal?: AbortSignal) =>
  (
    await call(
      client.GET("/api/v1/spaces/{spaceId}/entries", { signal, params: { path: { spaceId }, query: { parentId } } }),
    )
  ).items.sort(compareEntries);
export const createDirectory = (spaceId: string, parentId: string, name: string) =>
  call(
    client.POST("/api/v1/spaces/{spaceId}/directories", { params: { path: { spaceId } }, body: { parentId, name } }),
  );
// Without spaceId the target folder is in the entry's own space.
export async function moveFile(fileId: string, parentId: string, name: string, spaceId?: string) {
  const moved = await call(
    client.PATCH("/api/v1/files/{fileId}", { params: { path: { fileId } }, body: { spaceId, parentId, name } }),
  );
  // A move into another space copies the entry there, under a new ID, and
  // puts the original in the recycle bin.
  if (moved.id !== fileId) announceTrashed();
  return moved;
}
export const copyFile = (fileId: string, parentId: string, name: string, spaceId?: string) =>
  call(
    client.POST("/api/v1/files/{fileId}/copies", { params: { path: { fileId } }, body: { spaceId, parentId, name } }),
  );
export async function deleteFile(fileId: string) {
  const item = await call(client.DELETE("/api/v1/files/{fileId}", { params: { path: { fileId } } }));
  announceTrashed();
  return item;
}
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
): Promise<string | null> {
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
  if (!data) return "";

  const encoding = response.headers.get("Content-Encoding")?.toLowerCase();
  const length = response.headers.get("Content-Length");
  if ((!encoding || encoding === "identity") && length && /^\d+$/.test(length) && Number(length) > maxBytes) {
    void data.cancel().catch(() => undefined);
    return null;
  }

  const reader = data.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        // Report the limit without waiting for the transport to finish closing.
        void reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

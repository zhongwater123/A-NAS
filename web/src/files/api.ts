import { APIError, call, client } from "../api/client";
import type { FileEntry } from "../api.generated";
import { compareEntries } from "../lib/fileNames";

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
// Keep write validation out of the chunks that only browse folders.
export const moveFile = async (source: FileEntry, parentId: string, name: string, spaceId?: string) =>
  (await import("./mutationReceipts")).moveFile(source, parentId, name, spaceId);
export const copyFile = async (source: FileEntry, parentId: string, name: string, spaceId?: string) =>
  (await import("./mutationReceipts")).copyFile(source, parentId, name, spaceId);
export const deleteFile = async (source: FileEntry, originalPath: string) =>
  (await import("./mutationReceipts")).deleteFile(source, originalPath);

export const unconfirmedFileReceipt = (caught: unknown) =>
  caught instanceof APIError &&
  caught.status >= 200 &&
  caught.status < 300 &&
  caught.code === "file_receipt_unconfirmed";

export const fileDownloadURL = (fileId: string) => `/api/v1/files/${encodeURIComponent(fileId)}/content`;
export const fileRenderedPreviewURL = (fileId: string, size: "thumbnail" | "preview") =>
  `/api/v1/files/${encodeURIComponent(fileId)}/preview?size=${size}`;
export const filePreviewURL = (fileId: string) => `${fileDownloadURL(fileId)}?disposition=inline`;
export async function readFileTextPreview(fileId: string, signal?: AbortSignal) {
  const { data, response } = await client.GET("/api/v1/files/{fileId}/content", {
    params: { path: { fileId } },
    parseAs: "text",
    signal,
  });
  if (!response.ok) throw new APIError(response.status, "preview_failed", "无法读取文件预览");
  return data ?? "";
}

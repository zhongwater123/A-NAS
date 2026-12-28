import { hashKey, QueryClient, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { APIError } from "../api/client";
import { isTextPreviewable } from "../lib/fileTypes";
import { readFileTextPreview } from "./api";
import { FileBrowserItem, messageOf } from "./model";

const textPreviewLimit = 1024 * 1024;

// useTextPreview reads the text of a text file selected alone; a large one
// says why it is not shown. It is a query (TanStack Query, #271): selecting
// another file cancels the download of the last one, and a file selected
// again is read again.
export type TextPreview = {
  id: string;
  content?: string;
  error?: string;
  retry?: () => void;
  retrying?: boolean;
};

export function useTextPreview(item: FileBrowserItem | undefined, count: number): TextPreview | undefined {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false } } }),
  );
  const [retryKey, setRetryKey] = useState<string>();
  const shown = item?.entry?.kind === "file" && isTextPreviewable(item.name) && count === 1 ? item : undefined;
  const tooLarge = (shown?.sizeBytes ?? 0) > textPreviewLimit;
  const queryKey = ["files", "text", shown?.id, shown?.entry, shown?.sizeBytes];
  const previewKey = hashKey(queryKey);
  const text = useQuery(
    {
      queryKey,
      queryFn: ({ signal }) => readFileTextPreview(shown!.entry!.id, textPreviewLimit, signal),
      enabled: Boolean(shown) && !tooLarge,
      // A NAS on the local network can be reachable without internet access.
      networkMode: "always",
    },
    client,
  );
  // Only keep the retry button mounted for the exact query that initiated it.
  // Query still owns the request, including paused work and cancellation.
  if (retryKey !== undefined && (retryKey !== previewKey || text.fetchStatus === "idle")) setRetryKey(undefined);
  if (!shown) return undefined;
  if (tooLarge || text.data === null) return { id: shown.id, error: "文本超过 1 MiB，请下载后查看完整内容。" };
  if (retryKey === previewKey && text.fetchStatus !== "idle")
    return { id: shown.id, error: "正在重试文本预览…", retrying: true };
  if (text.data && text.data.content === undefined)
    return { id: shown.id, error: "无法识别文本的编码，请下载后打开。" };
  if (!text.error) return { id: shown.id, content: text.data?.content };
  const status = text.error instanceof APIError ? text.error.status : 0;
  const recoverable =
    text.error instanceof TypeError ||
    (text.error instanceof APIError && text.error.code === "network_error") ||
    status === 408 ||
    status === 429 ||
    (status >= 500 && status < 600);
  return {
    id: shown.id,
    content: text.data?.content,
    error: messageOf(text.error),
    retry: recoverable
      ? () => {
          setRetryKey(previewKey);
          void text.refetch({ cancelRefetch: false });
        }
      : undefined,
  };
}

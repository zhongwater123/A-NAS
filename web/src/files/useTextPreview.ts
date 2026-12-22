import { QueryClient, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import type { FileEntry } from "../api.generated";
import { isTextPreviewable } from "../lib/fileTypes";
import { readFileTextPreview } from "./api";
import { FileBrowserItem, messageOf } from "./model";

const textPreviewLimit = 1024 * 1024;

// useFileText reads the text of a file to show it; a file over 1 MiB is not
// read and says why. It is a query (TanStack Query, #271): another file
// cancels the download of the last one, and a file shown again is read again.
export function useFileText(entry: FileEntry | undefined): { content?: string; error?: string } | undefined {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false } } }),
  );
  const tooLarge = (entry?.sizeBytes ?? 0) > textPreviewLimit;
  const text = useQuery(
    {
      queryKey: ["files", "text", entry],
      queryFn: ({ signal }) => readFileTextPreview(entry!.id, signal),
      enabled: Boolean(entry) && !tooLarge,
    },
    client,
  );
  if (!entry) return undefined;
  if (tooLarge) return { error: "文本超过 1 MiB，请下载后查看完整内容。" };
  if (text.data === null) return { error: "无法识别文本的编码，请下载后打开。" };
  return { content: text.data, error: text.error ? messageOf(text.error) : undefined };
}

// useTextPreview reads the text of a text file selected alone, for the
// details panel.
export function useTextPreview(
  item: FileBrowserItem | undefined,
  count: number,
): { id: string; content?: string; error?: string } | undefined {
  const shown = item?.entry && isTextPreviewable(item.name) && count === 1 ? item : undefined;
  const text = useFileText(shown?.entry);
  return shown && text ? { id: shown.id, ...text } : undefined;
}

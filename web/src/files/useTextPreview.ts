import { QueryClient, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { isTextPreviewable } from "../lib/fileTypes";
import { readFileTextPreview } from "./api";
import { FileBrowserItem, messageOf } from "./model";

const textPreviewLimit = 1024 * 1024;

// useTextPreview reads the text of a text file selected alone; a large one
// says why it is not shown. It is a query (TanStack Query, #271): selecting
// another file cancels the download of the last one, and a file selected
// again is read again.
export function useTextPreview(
  item: FileBrowserItem | undefined,
  count: number,
): { id: string; content?: string; error?: string } | undefined {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false } } }),
  );
  const shown = item?.entry && isTextPreviewable(item.name) && count === 1 ? item : undefined;
  const tooLarge = (shown?.sizeBytes ?? 0) > textPreviewLimit;
  const text = useQuery(
    {
      queryKey: ["files", "text", shown?.id, shown?.entry, shown?.sizeBytes],
      queryFn: ({ signal }) => readFileTextPreview(shown!.entry!.id, signal),
      enabled: Boolean(shown) && !tooLarge,
      // A NAS on the local network can be reachable without internet access.
      networkMode: "always",
    },
    client,
  );
  if (!shown) return undefined;
  if (tooLarge) return { id: shown.id, error: "文本超过 1 MiB，请下载后查看完整内容。" };
  return { id: shown.id, content: text.data, error: text.error ? messageOf(text.error) : undefined };
}

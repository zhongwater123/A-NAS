import { QueryClient, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import type { FileEntry } from "../api.generated";
import { listEntries } from "./api";

export function foldersOnly(items: FileEntry[]) {
  return items.filter((item) => item.kind === "directory");
}

export function visibleFolders(items: FileEntry[]) {
  return items.filter((item) => item.kind === "directory" && !item.name.startsWith("."));
}

// Keep reads local to the dialog. Switching folders aborts the previous read.
// The NAS may still be reachable on the LAN when the browser reports offline.
export function usePickerEntries(spaceId: string, parentId: string, select?: (items: FileEntry[]) => FileEntry[]) {
  const [client] = useState(() => new QueryClient());
  return useQuery(
    {
      queryKey: ["files", "picker", spaceId, parentId],
      queryFn: ({ signal }) => listEntries(spaceId, parentId, signal),
      enabled: Boolean(spaceId),
      select,
      gcTime: 0,
      networkMode: "always",
      retry: false,
      refetchOnWindowFocus: false,
    },
    client,
  );
}

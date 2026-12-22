import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { currentSessionEpoch } from "../../api/client";
import { errorText } from "../../api/errorMessages";
import type { FileEntry } from "../../api.generated";
import { listEntries, listSpaces } from "../../files/api";
import type { PickedFile } from "../../lib/pickedFiles";
import { spaceLabel } from "../../lib/spaces";
import { readNasVideo } from "../api/nas";
import { refusal } from "../lib/localRead";

type Folder = { name: string; spaceId: string; id: string };

async function listing(folder?: Folder) {
  if (!folder) {
    // Administrative viewing grants read-only access to someone else's
    // space. Do not offer it as material for the administrator's project.
    return (await listSpaces())
      .filter((space) => !space.viewing)
      .map((space) => ({
        kind: "directory" as const,
        spaceId: space.id,
        id: "",
        name: spaceLabel(space),
      }));
  }
  return (await listEntries(folder.spaceId, folder.id)).filter(
    (entry) => entry.kind === "directory" || !refusal({ name: entry.name, size: entry.sizeBytes }),
  );
}

export function useNasListing(folder?: Folder) {
  return useQuery({
    queryKey: ["videocut", "nas", currentSessionEpoch(), folder?.spaceId, folder?.id],
    queryFn: () => listing(folder),
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
}

type Progress = { index: number; name: string; percent: number };

export function useNasRead(onPick: (items: PickedFile[]) => void) {
  const current = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<Progress>();
  const [error, setError] = useState<{ name: string; message: string }>();

  useEffect(() => () => current.current?.abort(), []);

  async function start(entries: FileEntry[]) {
    if (current.current || !entries.length) return;
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    const session = currentSessionEpoch();
    const picked: PickedFile[] = [];
    const total = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
    let complete = 0;
    let name = "";
    setError(undefined);
    try {
      // Read sequentially. Do not expose a partial batch or create a project
      // if the member closes the picker or one file is no longer accessible.
      for (const entry of entries) {
        name = entry.name;
        const index = picked.length + 1;
        let previous = -1;
        const report = (bytes: number) => {
          const percent = Math.floor(((complete + bytes) / total) * 100);
          if (signal.aborted || percent === previous) return;
          previous = percent;
          setProgress({ index, name: entry.name, percent });
        };
        report(0);
        const file = await readNasVideo(entry, signal, report);
        if (signal.aborted || currentSessionEpoch() !== session) return;
        complete += file.size;
        picked.push({ file, directories: [] });
      }
    } catch (err) {
      if (!signal.aborted) setError({ name, message: errorText(err) });
      return;
    } finally {
      if (current.current === controller) {
        current.current = null;
        if (!signal.aborted) setProgress(undefined);
      }
    }
    onPick(picked);
  }
  return {
    progress,
    error,
    start,
    clearError: () => setError(undefined),
    cancel() {
      current.current?.abort();
      current.current = null;
      setProgress(undefined);
    },
  };
}

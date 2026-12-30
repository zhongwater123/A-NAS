// Videos already on the NAS, picked for a project by reference (model/nas.ts):
// the folders to pick from, the videos registered a few at a time, and the
// project that takes them. A failure is the View's to say (ui/errors.ts).
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import type { FileEntry } from "../../../api.generated";
import type { Project } from "../../api/client";
import {
  createNasImport,
  type NasFolder,
  type NasProgress,
  NasReadError,
  type NasVideo,
  nasListingQuery,
  nasPreviewQuery,
  readNasVideos,
} from "../../model/nas";
import { type Failure, failureOf } from "./announce";
import { useNav } from "./nav";

export type { NasVideo } from "../../model/nas";

/** What a folder of the NAS has to pick from; without one, the member's spaces. */
export const useNasListing = (folder?: NasFolder) => useQuery(nasListingQuery(folder));

/** Where a video of the NAS picked in this session plays from, for its hover preview. */
export function useNasPreview(asset?: string) {
  const client = useQueryClient();
  return useQuery(nasPreviewQuery(client, asset)).data;
}

/**
 * The videos picked, read a few at a time and then handed to onPick, all
 * or none: closing the picker or one failure gives none. error names the
 * video that failed, or none (name empty) when onPick did.
 */
export function useNasRead(onPick: (items: NasVideo[]) => Promise<void>) {
  const current = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<NasProgress>();
  const [error, setError] = useState<{ name: string; failure: Failure }>();

  useEffect(() => () => current.current?.abort(), []);

  async function start(entries: FileEntry[]) {
    if (current.current || !entries.length) return;
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    setError(undefined);
    try {
      const picked = await readNasVideos(entries, signal, setProgress);
      if (picked) await onPick(picked);
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof NasReadError) setError({ name: err.name, failure: failureOf(err.cause) });
      else setError({ name: "", failure: failureOf(err) });
    } finally {
      if (current.current === controller) {
        current.current = null;
        if (!signal.aborted) setProgress(undefined);
      }
    }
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

/** Gives the videos to work, or makes a project of them and opens it. It throws what refused it. */
export function useNasImport(work?: Project) {
  const client = useQueryClient();
  const nav = useNav();
  const [give] = useState(createNasImport);
  return async (videos: NasVideo[], folderName?: string) => {
    const saved = await give(client, work, videos, folderName);
    if (saved && !work) nav.openWork(saved.id);
  };
}

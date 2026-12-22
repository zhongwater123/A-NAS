import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { APIError, currentSessionEpoch } from "../../api/client";
import { errorText } from "../../api/errorMessages";
import { requestKey } from "../../api/requestKey";
import type { FileEntry } from "../../api.generated";
import { listEntries, listSpaces } from "../../files/api";
import { spaceLabel } from "../../lib/spaces";
import { addFiles, createProject, type Project, putFileThumbnail } from "../api/client";
import { referenceNasVideo } from "../api/nas";
import { refusal } from "../lib/localRead";
import { useNav } from "./nav";
import { pool } from "./resources";
import { keys, useSetWork } from "./works";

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
  return (await listEntries(folder.spaceId, folder.id)).filter((entry) => {
    if (entry.kind === "directory") return true;
    // The photo service rejects dot-prefixed names. AppleDouble sidecars
    // such as ._clip.MOV also carry the original's video extension.
    return !entry.name.startsWith(".") && !refusal({ name: entry.name, size: entry.sizeBytes });
  });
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

export type NasVideo = Awaited<ReturnType<typeof referenceNasVideo>>;

export function useNasRead(onPick: (items: NasVideo[]) => Promise<void>) {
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
    const picked: NasVideo[] = [];
    let name = "";
    setError(undefined);
    try {
      // Read sequentially. Do not expose a partial batch or create a project
      // if the member closes the picker or one file is no longer accessible.
      for (const entry of entries) {
        name = entry.name;
        setProgress({ name, index: picked.length + 1, percent: Math.floor((picked.length * 100) / entries.length) });
        const video = await referenceNasVideo(entry, signal);
        if (signal.aborted || currentSessionEpoch() !== session) return;
        picked.push(video);
      }
      name = "";
      setProgress({ name, index: picked.length, percent: 100 });
      await onPick(picked);
    } catch (err) {
      if (!signal.aborted) setError({ name, message: errorText(err, name ? "nasVideo" : "videocut") });
      return;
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

// Only small preview JPEGs go back to the draft. A failed thumbnail must
// not discard a valid reference, or cause the project to be created twice.
const savePreview = pool(4);
async function savePreviews(work: Project, videos: NasVideo[], session: number) {
  const previews = new Map(videos.map(({ file, thumbnail }) => [file.nasAssetId, thumbnail]));
  await Promise.allSettled(
    work.files.map(async (file) => {
      if (file.hasThumbnail || !file.nasAssetId) return;
      const thumbnail = previews.get(file.nasAssetId);
      if (!thumbnail) return;
      await savePreview(async () => {
        if (session !== currentSessionEpoch()) return;
        const bytes = Uint8Array.from(atob(thumbnail), (char) => char.charCodeAt(0));
        await putFileThumbnail(
          work.id,
          file.id,
          new Blob([bytes], { type: "image/jpeg" }),
          AbortSignal.timeout(30_000),
        );
      });
    }),
  );
}

// NAS sources have already been probed. They never enter localImport's
// browser file pool, so a reopened NAS draft needs no file selection.
export function useNasImport(work?: Project) {
  const client = useQueryClient();
  const setWork = useSetWork();
  const nav = useNav();
  const pending = useRef<{ selection: string; key: string } | null>(null);
  return async (videos: NasVideo[]) => {
    const session = currentSessionEpoch();
    const files = videos.map((v) => v.file);
    const selection = JSON.stringify([session, files]);
    if (pending.current?.selection !== selection) pending.current = { selection, key: requestKey() };
    const saved = work ? await addFiles(work.id, files) : await createProject(files, undefined, pending.current.key);
    if (session !== currentSessionEpoch()) return;
    const linked = new Map(saved.files.map((file) => [file.nasAssetId, file]));
    if (
      !files.every((file) => {
        const source = linked.get(file.nasAssetId);
        return (
          source?.name === file.name &&
          source.size === file.size &&
          Date.parse(source.modifiedAt) === Date.parse(file.modifiedAt)
        );
      })
    )
      throw new APIError(409, "source_changed");
    pending.current = null;
    setWork(saved);
    if (!work) nav.openWork(saved.id);
    void client.invalidateQueries({ queryKey: keys.works });
    void savePreviews(saved, videos, session).then(() => {
      if (session !== currentSessionEpoch()) return;
      void client.invalidateQueries({ queryKey: keys.work(saved.id), exact: true });
    });
  };
}

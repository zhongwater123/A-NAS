// Videos already on the NAS, given to a project by reference: the folders to
// pick from, each video registered with the photo service, the project that
// takes them, and the preview of an entry picked in this session. Everything
// is held to the session it began in (currentSessionEpoch).
import { type QueryClient, queryOptions } from "@tanstack/react-query";

import { APIError, currentSessionEpoch } from "../../api/client";
import { requestKey } from "../../api/requestKey";
import type { FileEntry } from "../../api.generated";
import { filePreviewURL, listEntries, listSpaces, readEntries } from "../../files/api";
import { spaceLabel } from "../../lib/spaces";
import { addFiles, createProject, type Project, putFileThumbnail } from "../api/client";
import { referenceNasVideo } from "../api/nas";
import { refusal } from "../lib/localRead";
import { pool } from "./pool";
import { keys, putWork } from "./works";

export type NasFolder = { name: string; spaceId: string; id: string };
export type NasVideo = Awaited<ReturnType<typeof referenceNasVideo>>;
export type NasProgress = { index: number; name: string; percent: number };

async function listing(folder?: NasFolder) {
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

/** What a folder has to pick from; without one, the member's spaces. */
export const nasListingQuery = (folder?: NasFolder) =>
  queryOptions({
    queryKey: ["videocut", "nas", currentSessionEpoch(), folder?.spaceId, folder?.id],
    queryFn: () => listing(folder),
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });

/**
 * readNasVideos registers the entries one after another, telling each before
 * it is read (its name; none once all are). It answers undefined when given
 * up or the session changed: never part of them.
 */
export async function readNasVideos(
  entries: readonly FileEntry[],
  signal: AbortSignal,
  onProgress: (progress: NasProgress) => void,
): Promise<NasVideo[] | undefined> {
  const session = currentSessionEpoch();
  const picked: NasVideo[] = [];
  for (const entry of entries) {
    onProgress({
      name: entry.name,
      index: picked.length + 1,
      percent: Math.floor((picked.length * 100) / entries.length),
    });
    const video = await referenceNasVideo(entry, signal);
    if (signal.aborted || currentSessionEpoch() !== session) return undefined;
    picked.push(video);
  }
  onProgress({ name: "", index: picked.length, percent: 100 });
  return picked;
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

// A thumbnail belongs to the saved draft. Only the session that picked
// the entry may also stream an inline preview. Recheck the version after
// the hover delay, without downloading any bytes during import.
const previewKey = (session: number, asset: string) => ["videocut", "nasPreview", session, asset] as const;

/** Where an entry picked in this session plays from, while the file is still the one picked. */
export function nasPreviewQuery(client: QueryClient, asset?: string) {
  const session = currentSessionEpoch();
  const entry = asset ? client.getQueryData<FileEntry>(previewKey(session, asset)) : undefined;
  return queryOptions({
    queryKey: ["videocut", "nasInline", session, asset],
    enabled: !!entry,
    queryFn: async ({ signal }) => {
      if (!entry) return null;
      const items = await readEntries(entry.spaceId, entry.parentId, signal);
      if (session !== currentSessionEpoch()) return null;
      const original = items.find((item) => item.id === entry.id);
      return original &&
        original.name === entry.name &&
        original.sizeBytes === entry.sizeBytes &&
        original.modifiedAt === entry.modifiedAt
        ? filePreviewURL(entry.id)
        : null;
    },
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
}

/**
 * createNasImport gives videos of the NAS to a project, or makes one of them
 * (work undefined). The same videos tried again keep their request key, so a
 * project is not made twice. NAS sources have already been probed: they
 * never enter localImport's browser file pool, so a reopened NAS draft needs
 * no file selection. It answers the project, or undefined when the session
 * changed meanwhile.
 */
export function createNasImport() {
  let pending: { selection: string; key: string } | undefined;
  return async (client: QueryClient, work: Project | undefined, videos: NasVideo[]): Promise<Project | undefined> => {
    const session = currentSessionEpoch();
    const files = videos.map((v) => v.file);
    const selection = JSON.stringify([session, files]);
    if (pending?.selection !== selection) pending = { selection, key: requestKey() };
    const saved = work ? await addFiles(work.id, files) : await createProject(files, undefined, pending.key);
    if (session !== currentSessionEpoch()) return undefined;
    const linked = new Map(saved.files.map((file) => [file.nasAssetId, file]));
    const taken = files.every((file) => {
      const source = linked.get(file.nasAssetId);
      return (
        source?.name === file.name &&
        source.size === file.size &&
        Date.parse(source.modifiedAt) === Date.parse(file.modifiedAt)
      );
    });
    if (!taken) throw new APIError(409, "source_changed");
    pending = undefined;
    // Keep the picked entry for this signed-in session even when the
    // member spends more than the default five minutes choosing clips.
    client.setQueryDefaults(["videocut", "nasPreview"], { gcTime: Infinity });
    for (const video of videos) client.setQueryData(previewKey(session, video.file.nasAssetId), video.entry);
    putWork(client, saved);
    void client.invalidateQueries({ queryKey: keys.works });
    void savePreviews(saved, videos, session).then(() => {
      if (session !== currentSessionEpoch()) return;
      void client.invalidateQueries({ queryKey: keys.work(saved.id), exact: true });
    });
    return saved;
  };
}

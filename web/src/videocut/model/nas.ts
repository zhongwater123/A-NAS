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

/** A video of the NAS that could not be read (name), with what refused it as its cause. */
export class NasReadError extends Error {
  constructor(
    readonly name: string,
    cause: unknown,
  ) {
    super("NAS video not read", { cause });
  }
}

// Four at once leave the media worker half of its 8 slots, and the browser
// two of its 6 connections (measured in docs/specs/venus-v2-import.md).
const readSource = pool(4);

/**
 * readNasVideos registers the entries, several at once, and answers them in
 * the order given. Progress counts those done and names the first that is
 * not (none once all are). It answers undefined when given up or the session
 * changed, never part of them; the first failure stops the rest and is
 * thrown as a NasReadError.
 */
export async function readNasVideos(
  entries: readonly FileEntry[],
  signal: AbortSignal,
  onProgress: (progress: NasProgress) => void,
): Promise<NasVideo[] | undefined> {
  const session = currentSessionEpoch();
  // Given up or failed. AbortSignal.any would join the two, but Safari has it
  // only since 17.4.
  const stop = new AbortController();
  if (signal.aborted) stop.abort();
  signal.addEventListener("abort", () => stop.abort(), { once: true, signal: stop.signal });
  const stopped = () => stop.signal.aborted || currentSessionEpoch() !== session;
  const waiting = new Set(entries);
  const report = () => {
    const done = entries.length - waiting.size;
    const [first] = waiting;
    onProgress({
      name: first?.name ?? "",
      index: Math.min(done + 1, entries.length),
      percent: Math.floor((done * 100) / entries.length),
    });
  };
  report();
  const picked = await Promise.all(
    entries.map((entry) =>
      readSource(async () => {
        if (stopped()) return undefined;
        try {
          const video = await referenceNasVideo(entry, stop.signal);
          if (stopped()) return undefined;
          waiting.delete(entry);
          report();
          return video;
        } catch (err) {
          if (stopped()) return undefined;
          stop.abort();
          throw new NasReadError(entry.name, err);
        }
      }),
    ),
  );
  const videos = picked.filter((video) => video !== undefined);
  return stopped() || videos.length < entries.length ? undefined : videos;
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
 * project is not made twice. folderName is the folder that holds them all,
 * which names the project. NAS sources have already been probed: they
 * never enter localImport's browser file pool, so a reopened NAS draft needs
 * no file selection. It answers the project, or undefined when the session
 * changed meanwhile.
 */
export function createNasImport() {
  let pending: { selection: string; key: string } | undefined;
  return async (
    client: QueryClient,
    work: Project | undefined,
    videos: NasVideo[],
    folderName?: string,
  ): Promise<Project | undefined> => {
    const session = currentSessionEpoch();
    const files = videos.map((v) => v.file);
    const selection = JSON.stringify([session, files, folderName]);
    if (pending?.selection !== selection) pending = { selection, key: requestKey() };
    const saved = work
      ? await addFiles(work.id, files)
      : await createProject(files, undefined, pending.key, folderName);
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

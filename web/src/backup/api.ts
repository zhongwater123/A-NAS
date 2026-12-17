import { APIError, call, client } from "../api/client";
import { errorText } from "../api/errorMessages";
import type { FileEntry, Snapshot, SnapshotEntry, SnapshotSchedule, SnapshotScheduleSettings } from "../api.generated";
import { announceRestored, announceTrashed } from "../files/changes";
import { compareEntries } from "../lib/fileNames";

export type {
  RemovedEntry,
  RetentionTiers,
  ScheduleRun,
  Snapshot,
  SnapshotEntry,
  SnapshotMatch,
  SnapshotSchedule,
  SnapshotVersion,
} from "../api.generated";
export type SnapshotOrigin = Snapshot["origin"];
// How the space differs now at a snapshot entry's path: removed (deleted,
// moved or renamed), modified, or a folder with changes inside it.
export type SnapshotChange = NonNullable<SnapshotEntry["change"]>;
// The settings the backup center edits: those of a schedule as read, which
// it saves back whole.
export type ScheduleSettings = Pick<SnapshotSchedule, keyof SnapshotScheduleSettings>;
export type Frequency = SnapshotSchedule["frequency"];
export type Retention = SnapshotSchedule["retention"];

export const maxKeep = 100;

const space = (spaceId: string) => ({ params: { path: { spaceId } } });
const snapshot = (snapshotId: string) => ({ params: { path: { snapshotId } } });

export const listSnapshots = async (spaceId: string, signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/spaces/{spaceId}/snapshots", { ...space(spaceId), signal }))).items;
export const createSnapshot = (spaceId: string, name: string) =>
  call(client.POST("/api/v1/spaces/{spaceId}/snapshots", { ...space(spaceId), body: { name } }));
export const deleteSnapshot = (snapshotId: string) =>
  call(client.DELETE("/api/v1/snapshots/{snapshotId}", snapshot(snapshotId)));
export const keepSnapshot = (snapshotId: string) =>
  call(client.POST("/api/v1/snapshots/{snapshotId}/keep", snapshot(snapshotId)));
// listSnapshotEntries lists a snapshot's folder in 文件管理's order, so the
// same folder reads the same in a snapshot as it does now.
export const listSnapshotEntries = async (snapshotId: string, parentId = "") =>
  (
    await call(
      client.GET("/api/v1/snapshots/{snapshotId}/entries", { params: { path: { snapshotId }, query: { parentId } } }),
    )
  ).items.sort(compareEntries);
export const snapshotDownloadURL = (snapshotId: string, entryId: string) =>
  `/api/v1/snapshots/${encodeURIComponent(snapshotId)}/entries/${encodeURIComponent(entryId)}/content`;
// The in-place command only confirms a 201 with a saved file's identity.
// Validate it before telling other windows to refresh for a known write.
function isRestoredFile(entry: FileEntry | undefined) {
  return (
    entry?.kind === "file" &&
    typeof entry.id === "string" &&
    entry.id.length > 0 &&
    typeof entry.spaceId === "string" &&
    entry.spaceId.length > 0 &&
    typeof entry.name === "string" &&
    entry.name.length > 0 &&
    (entry.parentId === undefined || typeof entry.parentId === "string") &&
    Number.isInteger(entry.sizeBytes) &&
    entry.sizeBytes >= 0 &&
    typeof entry.modifiedAt === "string" &&
    Number.isFinite(Date.parse(entry.modifiedAt))
  );
}

// restoreEntry copies a file or a whole folder into parentId of the
// snapshot's space. With a replacement, a file of that name goes to the recycle bin
// and the restored file takes its place.
export async function restoreEntry(
  snapshotId: string,
  entryId: string,
  parentId: string,
  name: string,
  replacement?: { previousFileId: string },
) {
  const pending = client.POST("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", {
    params: { path: { snapshotId, entryId } },
    body: replacement ? { parentId, name, replace: true } : { parentId, name },
  });
  const restored = await call(pending);
  if (replacement) {
    const { status } = (await pending).response;
    // The restored file is newly created, whether in place or numbered.
    if (status !== 201 || !isRestoredFile(restored) || restored.id === replacement.previousFileId) {
      throw new APIError(status, "malformed_response");
    }
  }
  announceRestored(restored.spaceId);
  if (replacement) announceTrashed();
  return restored;
}
// restoreSnapshot copies everything a snapshot holds into a new folder.
export async function restoreSnapshot(snapshotId: string, parentId: string, name: string) {
  const folder = await call(
    client.POST("/api/v1/snapshots/{snapshotId}/restore", { ...snapshot(snapshotId), body: { parentId, name } }),
  );
  announceRestored(folder.spaceId);
  return folder;
}
export const listRemovedEntries = (spaceId: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/spaces/{spaceId}/removed-entries", { ...space(spaceId), signal }));
// listVersions reads the versions snapshots hold of a file in the space.
export const listVersions = (fileId: string) =>
  call(client.GET("/api/v1/files/{fileId}/versions", { params: { path: { fileId } } }));
export const getSchedule = (spaceId: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/spaces/{spaceId}/snapshot-schedule", { ...space(spaceId), signal }));
export const saveSchedule = (spaceId: string, settings: ScheduleSettings) =>
  call(client.PUT("/api/v1/spaces/{spaceId}/snapshot-schedule", { ...space(spaceId), body: settings }));
export const searchSnapshots = (spaceId: string, query: string, signal?: AbortSignal) =>
  call(
    client.GET("/api/v1/spaces/{spaceId}/snapshot-search", {
      params: { path: { spaceId }, query: { q: query } },
      signal,
    }),
  );

// messageOf words a failed request for people; the server's messages are for logs.
export function messageOf(error: unknown): string {
  return errorText(error, "backup");
}

export const isVolumeOffline = (error: unknown) => error instanceof APIError && error.code === "volume_unavailable";

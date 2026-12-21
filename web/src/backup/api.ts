import { APIError, call, client, failure, normalizeAPIError } from "../api/client";
import { errorText } from "../api/errorMessages";
import type { Snapshot, SnapshotEntry, SnapshotSchedule, SnapshotScheduleSettings } from "../api.generated";
import { validateSnapshot, validateSnapshotList } from "../backup.validators.generated";
import { validateFileEntry } from "../file-entry.validators.generated";
import { announceRestored, announceTrashed } from "../files/changes";
import { compareEntries } from "../lib/fileNames";
import { validateSnapshotSchedule } from "../snapshot-schedule.validators.generated";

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

export const listSnapshots = async (spaceId: string, signal?: AbortSignal) => {
  const { items } = await call(client.GET("/api/v1/spaces/{spaceId}/snapshots", { ...space(spaceId), signal }));
  if (!Array.isArray(items) || items.some((item) => item?.spaceId !== spaceId)) {
    throw new APIError(200, "malformed_response");
  }
  return items;
};
export async function listSnapshotsForReceiptCheck(spaceId: string, signal: AbortSignal) {
  const result = await call(
    client.GET("/api/v1/spaces/{spaceId}/snapshots", { ...space(spaceId), signal }).then((result) => {
      const { response, data } = result;
      if (
        response.ok &&
        (response.status !== 200 ||
          !validateSnapshotList(data) ||
          !data ||
          data.items.some((item) => item.spaceId !== spaceId || !item.id.trim()))
      ) {
        throw new APIError(response.status, "malformed_response");
      }
      return result;
    }),
  );
  return result.items;
}
export const createSnapshot = (spaceId: string, name: string) =>
  call(
    client.POST("/api/v1/spaces/{spaceId}/snapshots", { ...space(spaceId), body: { name } }).then((result) => {
      const { response, data } = result;
      // An OK HTTP response alone is not a receipt for the submitted snapshot.
      if (
        response.ok &&
        (response.status !== 201 ||
          !validateSnapshot(data) ||
          !data ||
          !data.id.trim() ||
          data.spaceId !== spaceId ||
          data.name !== name ||
          data.origin !== "manual")
      ) {
        throw new APIError(response.status, "malformed_response");
      }
      return result;
    }),
  );
export const deleteSnapshot = (snapshotId: string) =>
  call(
    client.DELETE("/api/v1/snapshots/{snapshotId}", snapshot(snapshotId)).then((result) => {
      if (result.response.ok && result.response.status !== 204) {
        throw new APIError(result.response.status, "malformed_response");
      }
      return result;
    }),
  );
export const keepSnapshot = (snapshotId: string) =>
  call(
    client.POST("/api/v1/snapshots/{snapshotId}/keep", snapshot(snapshotId)).then((result) => {
      const { response, data } = result;
      if (response.ok && (response.status !== 200 || !validateSnapshot(data))) {
        throw new APIError(response.status, "malformed_response");
      }
      return result;
    }),
  );
// listSnapshotEntries lists a snapshot's folder in 文件管理's order, so the
// same folder reads the same in a snapshot as it does now.
export const listSnapshotEntries = async (snapshotId: string, parentId = "", signal?: AbortSignal) =>
  (
    await call(
      client.GET("/api/v1/snapshots/{snapshotId}/entries", {
        params: { path: { snapshotId }, query: { parentId } },
        signal,
      }),
    )
  ).items.sort(compareEntries);
export const snapshotDownloadURL = (snapshotId: string, entryId: string) =>
  `/api/v1/snapshots/${encodeURIComponent(snapshotId)}/entries/${encodeURIComponent(entryId)}/content`;
// Only history replacement may put the current file of this name in the
// recycle bin. Ordinary copies use restoreCopy for their own receipts.
export async function restoreEntry(
  snapshotId: string,
  entryId: string,
  parentId: string,
  name: string,
  replacement: { previousFileId: string; spaceId: string },
) {
  const pending = client.POST("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", {
    params: { path: { snapshotId, entryId } },
    body: { parentId, name, replace: true },
  });
  const restored = await call(pending);
  const { status } = (await pending).response;
  // Both replacement and numbered fallback create a fresh file in the requested folder.
  if (
    status !== 201 ||
    !validateFileEntry(restored) ||
    restored?.kind !== "file" ||
    !restored.id ||
    restored.spaceId !== replacement.spaceId ||
    (restored.parentId ?? "") !== parentId ||
    !restored.name ||
    restored.id === replacement.previousFileId
  ) {
    throw new APIError(status, "malformed_response");
  }
  announceRestored(restored.spaceId);
  announceTrashed();
  return restored;
}
export const listRemovedEntries = (spaceId: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/spaces/{spaceId}/removed-entries", { ...space(spaceId), signal }));
// listVersions reads the versions snapshots hold of a file in the space.
export const listVersions = (fileId: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/files/{fileId}/versions", { params: { path: { fileId } }, signal }));
async function scheduleReceipt(spaceId: string, pending: ReturnType<typeof getScheduleResponse>) {
  const result = await pending;
  if (!result.response.ok) throw failure(result.response.status, result.error);
  if (result.response.status !== 200 || !validateSnapshotSchedule(result.data) || result.data?.spaceId !== spaceId) {
    throw new APIError(result.response.status, "malformed_response");
  }
  return result.data;
}
const getScheduleResponse = (spaceId: string, signal?: AbortSignal) =>
  client.GET("/api/v1/spaces/{spaceId}/snapshot-schedule", { ...space(spaceId), signal });
export const getSchedule = (spaceId: string, signal?: AbortSignal) =>
  scheduleReceipt(spaceId, getScheduleResponse(spaceId, signal));
export const saveSchedule = (spaceId: string, settings: ScheduleSettings) =>
  scheduleReceipt(
    spaceId,
    client.PUT("/api/v1/spaces/{spaceId}/snapshot-schedule", { ...space(spaceId), body: settings }),
  );
export const scheduleSaveUnconfirmed = (error: unknown) => {
  const { status } = normalizeAPIError(error);
  // The update validates the request before writing (422). Its final read
  // can answer 403 after the write if access was withdrawn.
  return status !== 422;
};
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

// Retry only temporary read failures, not a removed or inaccessible target.
export const canRetryBackupRead = (error: unknown) =>
  error instanceof APIError &&
  (error.code === "network_error" || error.status === 408 || error.status === 429 || error.status >= 500);

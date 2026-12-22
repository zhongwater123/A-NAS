import { APIError, call, client, normalizeAPIError } from "../api/client";
import { errorCodeText, errorText } from "../api/errorMessages";
import { receipt } from "../api/receipt";
import type { FileEntry, Snapshot, SnapshotEntry, SnapshotSchedule, SnapshotScheduleSettings } from "../api.generated";
import { validateSnapshot } from "../backup.validators.generated";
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

// The status and code pairs of refusals known to come before anything is written.
type Refusals = Readonly<Record<number, readonly string[]>>;

// Every write can be refused with these before its handler runs.
const gateRefusals: Refusals = {
  400: ["invalid_request"],
  401: ["authentication_required"],
  403: ["csrf_failed", "password_change_required", "not_allowed_for_vnas"],
  413: ["request_too_large"],
};

// refused says that the service turned a write down before writing anything;
// own lists the refusals of that write's handler.
export const refused = (error: unknown, own: Refusals = {}) =>
  error instanceof APIError && [gateRefusals, own].some((table) => Boolean(table[error.status]?.includes(error.code)));

// A receipt check reads the list strictly: every row must be a complete
// snapshot with an ID. The poll only needs the rows to belong to the space.
export const listSnapshots = async (spaceId: string, signal?: AbortSignal, strict = false) =>
  (
    await receipt(
      client.GET("/api/v1/spaces/{spaceId}/snapshots", { ...space(spaceId), signal }),
      200,
      (data) =>
        Array.isArray(data?.items) &&
        data.items.every(
          (item) => item?.spaceId === spaceId && (!strict || (validateSnapshot(item) && item.id.trim() !== "")),
        ),
    )
  ).items;
export const createSnapshot = (spaceId: string, name: string) =>
  // An OK HTTP response alone is not a receipt for the submitted snapshot.
  receipt(
    client.POST("/api/v1/spaces/{spaceId}/snapshots", { ...space(spaceId), body: { name } }),
    201,
    (data) =>
      validateSnapshot(data) &&
      !!data?.id.trim() &&
      data.spaceId === spaceId &&
      data.name === name &&
      data.origin === "manual",
  );
export const deleteSnapshot = (snapshotId: string) =>
  receipt(client.DELETE("/api/v1/snapshots/{snapshotId}", snapshot(snapshotId)), 204);
// Keeping turns the snapshot into a manual one in the same space.
export const keepSnapshot = (target: Pick<Snapshot, "id" | "spaceId">) =>
  receipt(
    client.POST("/api/v1/snapshots/{snapshotId}/keep", snapshot(target.id)),
    200,
    (data) =>
      validateSnapshot(data) && data?.id === target.id && data.spaceId === target.spaceId && data.origin === "manual",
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
  const restored = await receipt(
    client.POST("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", {
      params: { path: { snapshotId, entryId } },
      body: { parentId, name, replace: true },
    }),
    201,
    // Both replacement and numbered fallback create a fresh file in the requested folder.
    (data) =>
      validateFileEntry(data) &&
      data?.kind === "file" &&
      !!data.id &&
      data.spaceId === replacement.spaceId &&
      (data.parentId ?? "") === parentId &&
      !!data.name &&
      data.id !== replacement.previousFileId,
  );
  announceRestored(restored.spaceId);
  announceTrashed();
  return restored;
}
export const listRemovedEntries = (spaceId: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/spaces/{spaceId}/removed-entries", { ...space(spaceId), signal }));
// listVersions reads the live catalog path and versions of a file or directory.
export const listVersions = (fileId: string, signal?: AbortSignal) =>
  receipt(
    client.GET("/api/v1/files/{fileId}/versions", { params: { path: { fileId } }, signal }),
    200,
    // The endpoint reports the live name and path, but no current file ID.
    (data) =>
      !!data &&
      typeof data.inSpace === "boolean" &&
      (data.kind === "file" || data.kind === "directory") &&
      typeof data.name === "string" &&
      !!data.name &&
      typeof data.path === "string" &&
      data.path.split("/").at(-1) === data.name &&
      Array.isArray(data.versions),
  );

// Actionable history must still belong to the entry opened by the person.
// A parent folder may have been renamed; the basename must remain the same.
export const listVerifiedFileVersions = async (file: Pick<FileEntry, "id" | "name" | "kind">, signal?: AbortSignal) => {
  const found = await listVersions(file.id, signal);
  if (!found.inSpace || found.name !== file.name || found.kind !== file.kind)
    throw new APIError(200, "malformed_response");
  return found;
};
const scheduleReceipt = (spaceId: string, pending: ReturnType<typeof getScheduleResponse>) =>
  receipt(pending, 200, (data) => validateSnapshotSchedule(data) && data?.spaceId === spaceId);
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
  // Past the gate, the update validates the request before writing (422). Its final read
  // can answer 403 after the write if access was withdrawn.
  return status !== 422 && !refused(error);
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

// statedReason words why a write failed when the service said so. A dropped
// connection, an unreadable reply or an internal error states no reason.
const unstated = ["network_error", "malformed_response", "request_failed", "internal_error"];
export const statedReason = (error: unknown) =>
  (error instanceof APIError && !unstated.includes(error.code) && errorCodeText(error.code, "backup")) || "";

export const isVolumeOffline = (error: unknown) => error instanceof APIError && error.code === "volume_unavailable";

// Retry only temporary read failures, not a removed or inaccessible target.
export const canRetryBackupRead = (error: unknown) =>
  error instanceof APIError &&
  (error.code === "network_error" || error.status === 408 || error.status === 429 || error.status >= 500);

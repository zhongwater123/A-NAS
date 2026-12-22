import { client } from "../api/client";
import type { FileEntry } from "../api.generated";
import { validateFileEntry } from "../file-entry.validators.generated";
import { announceRestored } from "../files/changes";
import { gateRefusals, receipt, reported } from "./api";

export class RestoreUnconfirmed extends Error {}

// Precisely the errors the file service reports. Generic status codes (for
// example from a proxy) do not tell whether the restore reached that service.
const reportedErrors = {
  403: ["forbidden"],
  404: ["not_found"],
  409: ["name_conflict", "source_changed"],
  422: ["name_too_long", "name_not_portable", "validation_failed"],
  423: ["volume_unavailable"],
  507: ["insufficient_storage"],
};

// A copy never replaces a live entry, changes space or chooses another
// name. A folder's entry confirms the service finished the whole request;
// finding that name in a later listing says nothing about completeness.
export async function restoreCopy(
  source: { snapshotId: string; entryId?: string },
  target: { spaceId: string; parentId: string; name: string; kind: FileEntry["kind"] },
) {
  const { snapshotId, entryId } = source;
  const { parentId, name } = target;
  const body = { parentId, name };
  const pending =
    entryId === undefined
      ? client.POST("/api/v1/snapshots/{snapshotId}/restore", { params: { path: { snapshotId } }, body })
      : client.POST("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", {
          params: { path: { snapshotId, entryId } },
          body,
        });
  let restored: FileEntry;
  try {
    restored = await receipt(
      pending,
      201,
      (data) =>
        validateFileEntry(data) &&
        !!data?.id.trim() &&
        data.id !== entryId &&
        data.spaceId === target.spaceId &&
        (data.parentId ?? "") === parentId &&
        data.name === name &&
        data.kind === target.kind,
    );
  } catch (caught) {
    if (reported(caught, gateRefusals) || reported(caught, reportedErrors)) throw caught;
    throw new RestoreUnconfirmed();
  }
  announceRestored(restored.spaceId);
  return restored;
}

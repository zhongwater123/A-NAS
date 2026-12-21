import { APIError, call, client } from "../api/client";
import type { FileEntry } from "../api.generated";
import { validateFileEntry } from "../file-entry.validators.generated";
import { announceRestored } from "../files/changes";

export class RestoreUnconfirmed extends Error {}

// Precisely the errors the file service reports. Generic status codes (for
// example from a proxy) do not tell whether the restore reached that service.
const reportedErrors: Record<number, readonly string[]> = {
  403: ["forbidden", "not_allowed_for_vnas"],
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
    restored = await call(pending);
  } catch (caught) {
    if (caught instanceof APIError && reportedErrors[caught.status]?.includes(caught.code)) throw caught;
    throw new RestoreUnconfirmed();
  }
  const { status } = (await pending).response;
  if (
    status !== 201 ||
    !validateFileEntry(restored) ||
    !restored.id.trim() ||
    restored.id === entryId ||
    restored.spaceId !== target.spaceId ||
    (restored.parentId ?? "") !== parentId ||
    restored.name !== name ||
    restored.kind !== target.kind
  )
    throw new RestoreUnconfirmed();
  announceRestored(restored.spaceId);
  return restored;
}

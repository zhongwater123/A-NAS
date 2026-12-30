import { call, client, watchSession } from "../api/client";
import { receipt } from "../api/receipt";
import type { TrashItem, TrashRestore } from "../api.generated";
import { announceRestored } from "../files/changes";
import { validateRestoredEntry } from "../trash-restore.validators.generated";

export const listTrash = async (signal?: AbortSignal) => (await call(client.GET("/api/v1/trash", { signal }))).items;
// RestoreConflict is what a restore does when its name is taken: ask answers
// name_conflict, rename keeps both under "name (恢复)", replace (files only)
// sends the file of that name to the recycle bin.
export type RestoreConflict = TrashRestore["conflict"];

// restoreTrash puts an item back under name. A reply that does not name that
// item is no proof that it is back.
export async function restoreTrash(item: TrashItem, name: string, conflict: RestoreConflict) {
  const sameSession = watchSession();
  const restored = await receipt(
    client.POST("/api/v1/trash/{trashId}/restore", {
      params: { path: { trashId: item.id } },
      body: { parentId: "", name, conflict },
    }),
    200,
    (entry) =>
      entry !== undefined &&
      validateRestoredEntry(entry) &&
      Boolean(entry.id && entry.name) &&
      entry.id === item.entryId &&
      entry.spaceId === item.spaceId &&
      entry.kind === item.kind,
  );
  // A completed restore still affects other Files windows in this login,
  // even if Trash closed after admission. Never notify a different login.
  if (sameSession()) announceRestored(restored.spaceId);
  return restored;
}

export const purgeTrash = (trashId: string) =>
  receipt(client.DELETE("/api/v1/trash/{trashId}", { params: { path: { trashId } } }), 204);

import { call, client, requireNoContent } from "../api/client";
import type { TrashRestore } from "../api.generated";
import { announceRestored } from "../files/changes";

export const listTrash = async (signal?: AbortSignal) => (await call(client.GET("/api/v1/trash", { signal }))).items;
// RestoreConflict is what a restore does when its name is taken: ask answers
// name_conflict, rename keeps both under "name (恢复)", replace (files only)
// sends the file of that name to the recycle bin.
export type RestoreConflict = TrashRestore["conflict"];
export async function restoreTrash(trashId: string, name: string, conflict: RestoreConflict = "ask") {
  const restored = await call(
    client.POST("/api/v1/trash/{trashId}/restore", {
      params: { path: { trashId } },
      body: { parentId: "", name, conflict },
    }),
  );
  announceRestored(restored.spaceId);
  return restored;
}
export const purgeTrash = (trashId: string) =>
  call(requireNoContent(client.DELETE("/api/v1/trash/{trashId}", { params: { path: { trashId } } })));

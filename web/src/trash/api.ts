import { call, client, watchSession } from "../api/client";
import { receipt } from "../api/receipt";
import type { TrashRestore } from "../api.generated";
import { announceRestored } from "../files/changes";

export const listTrash = async (signal?: AbortSignal) => (await call(client.GET("/api/v1/trash", { signal }))).items;
// RestoreConflict is what a restore does when its name is taken: ask answers
// name_conflict, rename keeps both under "name (恢复)", replace (files only)
// sends the file of that name to the recycle bin.
export type RestoreConflict = TrashRestore["conflict"];
const requestRestore = (trashId: string, name: string, conflict: RestoreConflict) =>
  client.POST("/api/v1/trash/{trashId}/restore", {
    params: { path: { trashId } },
    body: { parentId: "", name, conflict },
  });

export async function restoreTrash(trashId: string, name: string, conflict: RestoreConflict = "ask") {
  const sameSession = watchSession();
  const restored = await call(requestRestore(trashId, name, conflict));
  // A completed restore still affects other Files windows in this login,
  // even if Trash closed after admission. Never notify a different login.
  if (sameSession()) announceRestored(restored.spaceId);
  return restored;
}

// Single restore notices need the HTTP receipt as well as its entry.
// The panel confirms the scope before announcing success to other windows.
export const restoreTrashReceipt = (trashId: string, name: string, conflict: RestoreConflict) =>
  call(
    requestRestore(trashId, name, conflict).then(({ data: entry, ...result }) => ({
      ...result,
      data: { status: result.response.status, entry },
    })),
  );
export type RestoreReceipt = Awaited<ReturnType<typeof restoreTrashReceipt>>;
export const purgeTrash = (trashId: string) =>
  receipt(client.DELETE("/api/v1/trash/{trashId}", { params: { path: { trashId } } }), 204);

import { APIError, call, client } from "../api/client";
import type { DeletionChoice, HealthFinding, StoragePlan, ViewingGrant, Volume, VolumeLayout } from "../api.generated";
import { layouts } from "./layouts";

export type HealthFindingCode = HealthFinding["code"];
export type ViewingScope = ViewingGrant["scope"];
// The step a running storage plan is at on the device, or the one it stopped in.
export type StorageStep = NonNullable<StoragePlan["step"]>;

export const listUsers = async (signal?: AbortSignal) => (await call(client.GET("/api/v1/users", { signal }))).items;
export const createMember = (username: string, password: string) =>
  call(client.POST("/api/v1/users", { body: { username, password } }).then((result) => receiptStatus(result, 201)));
export const resetMember = (userId: string, password: string) =>
  call(client.PATCH("/api/v1/users/{userId}/credential", { params: { path: { userId } }, body: { password } }));
export const disableMember = (userId: string) =>
  call(client.POST("/api/v1/users/{userId}/disable", { params: { path: { userId } } }));
export const enableMember = (userId: string) =>
  call(client.POST("/api/v1/users/{userId}/enable", { params: { path: { userId } } }));
export const scheduleDeletion = (
  userId: string,
  password: string,
  personalSpace: DeletionChoice,
  library: DeletionChoice,
) =>
  call(
    client
      .PUT("/api/v1/users/{userId}/deletion", {
        params: { path: { userId } },
        body: { password, personalSpace, library },
      })
      .then((result) => receiptStatus(result, 200)),
  );
export const cancelDeletion = (userId: string) =>
  call(
    client
      .DELETE("/api/v1/users/{userId}/deletion", { params: { path: { userId } } })
      .then((result) => receiptStatus(result, 204)),
  );
export const startViewing = (userId: string, password: string, reason: string, scope: ViewingScope = "space") =>
  call(
    client.POST("/api/v1/users/{userId}/viewing", { params: { path: { userId } }, body: { password, reason, scope } }),
  );
export const endViewing = (grantId: string) =>
  call(client.DELETE("/api/v1/viewing/{grantId}", { params: { path: { grantId } } }));

// An unexpected success status does not confirm a membership change.
function receiptStatus<Result extends { response: Response }>(result: Result, expected: 200 | 201 | 204): Result {
  if (result.response.ok && result.response.status !== expected) {
    throw new APIError(result.response.status, "malformed_response");
  }
  return result;
}

const requestVolumes = (signal?: AbortSignal) => client.GET("/api/v1/volumes", { signal });
export const listVolumes = async () => (await call(requestVolumes())).items;

const volumeStates = new Set<Volume["state"]>(["creating", "available", "degraded", "unavailable", "read_only"]);

export async function readSettingsVolumes(signal: AbortSignal) {
  const data = await call(requestVolumes(signal).then((result) => receiptStatus(result, 200)));
  // An unrecognizable response is not an empty volume list, and must not
  // offer to initialize or change a volume. Check the fields those choices use.
  if (
    !Array.isArray(data?.items) ||
    data.items.some(
      (item) =>
        typeof item?.id !== "string" ||
        !item.id ||
        !Array.isArray(item.diskIds) ||
        item.diskIds.some((id: unknown) => typeof id !== "string") ||
        !Object.hasOwn(layouts, item.layout) ||
        !volumeStates.has(item.state),
    )
  ) {
    throw new APIError(0, "malformed_response");
  }
  return data.items;
}
export const createStoragePlan = (diskIds: string[], layout?: VolumeLayout) =>
  call(client.POST("/api/v1/storage/plans", { body: { diskIds, layout } }));
export const continueVolumeConversion = (volumeId: string) =>
  call(client.POST("/api/v1/volumes/{volumeId}/conversion", { params: { path: { volumeId } } }));
export const confirmStoragePlan = (planId: string, confirmationPhrase: string) =>
  call(
    client.POST("/api/v1/storage/plans/{planId}/confirm", {
      params: { path: { planId } },
      body: { confirmationPhrase },
    }),
  );
// executeStoragePlan starts a confirmed plan, or retries one that needs
// attention; the device runs it on whether or not this page stays open.
export const executeStoragePlan = (planId: string) =>
  call(client.POST("/api/v1/storage/plans/{planId}/execute", { params: { path: { planId } } }));
export const getStoragePlan = (operationId: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/operations/{operationId}", { params: { path: { operationId } }, signal }));
// listUnfinishedStoragePlans finds a plan running on the device, or one that
// stopped, after the page was closed or reloaded.
export const listUnfinishedStoragePlans = async () => (await call(client.GET("/api/v1/storage/plans"))).items;
export const cancelStoragePlan = (planId: string) =>
  call(client.POST("/api/v1/storage/plans/{planId}/cancel", { params: { path: { planId } } }));

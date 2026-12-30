import { APIError, client, failure } from "../api/client";
import type { Notification } from "../api.generated";

// pendingNotices reads the account notices still waiting for acknowledgement.
export async function pendingNotices(signal: AbortSignal): Promise<Notification[]> {
  const { data, error, response } = await client.GET("/api/v1/notifications", {
    signal,
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) throw failure(response.status, error);
  // The generated 200 validator checks the whole response shape. Nothing
  // short of the complete, uncached pending list proves an ID is absent.
  if (response.status !== 200 || response.headers.has("Content-Range") || !data) {
    throw new APIError(response.status, "malformed_response");
  }
  const { items } = data;
  if (new Set(items.map((item) => item.id)).size !== items.length) {
    throw new APIError(response.status, "malformed_response");
  }
  return items;
}

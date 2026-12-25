import { APIError, call, client } from "../api/client";
import { expectedStatus } from "../api/expectedStatus";
import { validateVolumeList } from "../volume.validators.generated";

// Only Settings uses the entire volume snapshot to offer storage actions.
// Keep its response validator out of the desktop shell and the Files read.
export async function readSettingsVolumes(signal: AbortSignal) {
  const body = await call(client.GET("/api/v1/volumes", { signal, middleware: [expectedStatus(200)] }));
  if (!validateVolumeList(body)) throw new APIError(0, "malformed_response");
  // A shaped response still needs an actionable volume identity.
  if (body.items.some((volume) => volume.id === "")) throw new APIError(0, "malformed_response");
  return body.items;
}

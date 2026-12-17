import { APIError, call } from "../api/client";
import { validateVolumeList } from "../volume.validators.generated";
import { requestVolumes } from "./api";

// Only Settings uses the entire volume snapshot to offer storage actions.
// Keep its response validator out of the desktop shell and the Files read.
export async function readSettingsVolumes(signal: AbortSignal) {
  const body = await call(
    requestVolumes(signal).then((reply) => {
      if (reply.response.ok && reply.response.status !== 200)
        throw new APIError(reply.response.status, "malformed_response");
      return reply;
    }),
  );
  if (!validateVolumeList(body)) throw new APIError(0, "malformed_response");
  // A shaped response still needs an actionable volume identity.
  if (body.items.some((volume) => volume.id === "")) throw new APIError(0, "malformed_response");
  return body.items;
}

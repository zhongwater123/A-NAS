import { APIError } from "./client";
import { type ErrorDomain, errorCodeText, errorText } from "./errorMessages";
import { readInTime } from "./readInTime";

// The one rule for a write that failed (docs/specs/web-errors-and-time.md).
// What the NAS refused is told with its reason. Anything else may have taken
// effect: the window reads the list again and asks the member to look. It
// never sends the write again by itself.

// A dropped connection, an unreadable reply, a server in between or a failure
// midway states no reason. Neither does a cancel the NAS is still recording.
const noReason = new Set([
  "network_error",
  "malformed_response",
  "request_failed",
  "internal_error",
  "upload_receipt_pending",
]);

// refusalReason words why the NAS turned a write down, or is empty when it
// did not say so.
export function refusalReason(error: unknown, domain?: ErrorDomain): string {
  if (!(error instanceof APIError) || noReason.has(error.code)) return "";
  return error.status < 500 ? errorText(error, domain) : (errorCodeText(error.code, domain) ?? "");
}

// alreadyGone: a removal that finds nothing to remove has done its work.
export const alreadyGone = (error: unknown) =>
  error instanceof APIError && error.status === 404 && error.code === "not_found";

const rereadLimit = 15_000;
export const rereadLabel = "重新读取";

export interface WriteFailure {
  text: string;
  // The list could not be read again: offer rereadLabel with the text.
  stale: boolean;
}

// afterFailedWrite reads the affected list again, whatever the failure was,
// and says what to tell the member. reread rejects when the read failed.
export async function afterFailedWrite(
  error: unknown,
  reread: (signal: AbortSignal) => Promise<unknown>,
  { domain, cancelled = new AbortController().signal }: { domain?: ErrorDomain; cancelled?: AbortSignal } = {},
): Promise<WriteFailure> {
  const reason = refusalReason(error, domain);
  try {
    await readInTime(reread, cancelled, rereadLimit);
    return { text: reason || "没有收到 NAS 的答复，请核对列表", stale: false };
  } catch {
    return { text: reason || "没有收到 NAS 的答复，列表也没有更新", stale: !reason };
  }
}

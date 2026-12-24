// What the View says of a failure (docs/specs/videocut-web-layers.md, 方案):
// the one file of ui/ that reaches the site's error words
// (src/api/errorMessages.ts). It reads a failure's fields; its cause goes to
// errorText alone, for the general words of the network, 401 and 5xx.
import { errorCodeText, errorText } from "../../api/errorMessages";
import { forMember } from "../lib/words";
import { messages } from "./messages";

// A failure as app/ hands it over (model/errors.ts's Failure, which ui/ does not import).
interface Failed {
  code?: string;
  status?: number;
  message?: string;
  cause: unknown;
}

/**
 * failureText is what a request that failed says: an edit the server
 * refused (edit_refused, 422) in the server's words, as the contract has it,
 * such as 这段素材已经在成片里了 (M7-4, #952 P2-4); anything else as errors are.
 */
export const failureText = (failure: Failed): string =>
  (failure.code === "edit_refused" && forMember(failure.message)) || errorText(failure.cause, "videocut");

/** nasFailureText is why a video picked on the NAS (name) could not be read or, without a name, why the project refused them all. */
export const nasFailureText = ({ name, failure }: { name: string; failure: Failed }): string =>
  errorText(failure.cause, name ? "nasVideo" : "videocut");

// CONTACT_FROM is from which failure in a row a failed export also says to
// contact us: the third (retries counts the retries before this failure).
const CONTACT_FROM = 3;

/** 导出失败 · 原因, as PRD A.3 and the prototype write it; from the third failure in a row also to contact us. */
export function exportFailureText(failed: { reason: keyof typeof messages.exportFailureReason; retries: number }) {
  const reason = `${messages.exportFailed} · ${messages.exportFailureReason[failed.reason]}`;
  return failed.retries + 1 >= CONTACT_FROM ? `${reason} · ${messages.tooManyRetries}` : reason;
}

/**
 * limitText says a limit the server refused a request by (422), as
 * too_many_projects, in the words of api/errorMessages.ts; undefined for a
 * failure that retrying may get past.
 */
export const limitText = (failure: Failed): string | undefined =>
  failure.status === 422 && failure.code !== undefined ? errorCodeText(failure.code, "videocut") : undefined;

// Why the photo library's part of an upload stopped, as model/venusUpload.ts
// keeps it: its reason, and the words of whatever failed.
interface UploadFailed {
  reason?: "noLibrary" | "canceled" | "failed";
  message: string;
}

/** uploadFailureText is an upload's failure in words: the library's reason, or what failed as it said it. */
export function uploadFailureText(failure: UploadFailed): string {
  switch (failure.reason) {
    case "noLibrary":
      return messages.noLibrary;
    case "canceled":
      return messages.uploadCanceled;
    default:
      // An Error with no message (#1273 review) says what failed in general.
      return failure.message || messages.uploadFailed;
  }
}

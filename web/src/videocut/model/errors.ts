// A request's failure as data (docs/specs/videocut-web-layers.md, 方案):
// app/ branches on its code and status, never on the error's class, and the
// View says it through ui/errors.ts. cause is the error itself, only for the
// site's errorText to find the general words (network, 401, 5xx) it keeps.
import { APIError } from "../../api/client";

export interface Failure {
  code?: string;
  status?: number;
  message?: string;
  cause: unknown;
}

/** failureOf takes a request's error apart: an APIError's code, status and message; another error's message. */
export function failureOf(error: unknown): Failure {
  if (error instanceof APIError)
    return { code: error.code, status: error.status, message: error.message, cause: error };
  if (error instanceof Error) return { message: error.message, cause: error };
  return { cause: error };
}

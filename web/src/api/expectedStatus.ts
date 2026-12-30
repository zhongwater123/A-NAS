import { APIError } from "./client";

// expectedStatus is middleware for a call that only one success status
// completes: a different 2xx is not the snapshot or the receipt asked for.
// It runs before the body is parsed, which need not be usable JSON then.
export const expectedStatus = (status: number) => ({
  onResponse({ response }: { response: Response }) {
    if (response.ok && response.status !== status) throw new APIError(response.status, "malformed_response");
  },
});

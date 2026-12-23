import { APIError, call } from "./client";

// receipt accepts an OK reply only with the expected status and a matching
// body. Anything else is malformed: the request may or may not have taken effect.
export function receipt<Data>(
  pending: Promise<{ data?: Data; error?: unknown; response: Response }>,
  status: number,
  matches: (data: Data | undefined) => boolean = () => true,
) {
  return call(
    pending.then((result) => {
      const { response, data } = result;
      if (response.ok && (response.status !== status || !matches(data))) {
        throw new APIError(response.status, "malformed_response");
      }
      return result;
    }),
  );
}

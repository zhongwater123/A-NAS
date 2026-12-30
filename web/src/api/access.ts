import { QueryCache } from "@tanstack/react-query";

import { APIError } from "./client";

// accessDenied: the server refused this account; what it read before must go.
export const accessDenied = (error: unknown): error is APIError =>
  error instanceof APIError && (error.status === 401 || error.status === 403);

// accessLost also counts an item that is gone, for reads of one channel,
// library or share: the server answers 404 for one the account may not see.
export const accessLost = (error: unknown): error is APIError =>
  accessDenied(error) || (error instanceof APIError && error.status === 404);

// forgetWhen is a query cache that drops a query's data on such an error, so
// that a later transient error does not bring back data from before it.
export const forgetWhen = (refused: (error: unknown) => boolean) =>
  new QueryCache({
    onError(error, query) {
      if (refused(error)) query.setState({ data: undefined, dataUpdatedAt: 0 });
    },
  });

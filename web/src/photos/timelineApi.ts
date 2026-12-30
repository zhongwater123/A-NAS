import { APIError, call, client } from "../api/client";
import { validatePhotoTimeline } from "../photo-timeline.validators.generated";

// A month page is checked at the API boundary, before the timeline can show
// even a prefix of it. Non-success replies keep the usual status and code.
export const listTimelineMonth = (libraryId: string, month: string, cursor: string, signal: AbortSignal) =>
  call(
    client
      .GET("/api/v1/photos/libraries/{libraryId}/timeline", {
        params: { path: { libraryId }, query: { month, cursor: cursor || undefined, limit: 500 } },
        signal,
      })
      .then((result) => {
        const { data, response } = result;
        if (response.ok) {
          signal.throwIfAborted();
          if (response.status !== 200 || !validatePhotoTimeline(data))
            throw new APIError(response.status, "malformed_response");
        }
        return result;
      }),
  );

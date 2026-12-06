import { renderHook, waitFor } from "@testing-library/react";
import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { entry } from "../test/handlers/files";
import { http, server } from "../test/server";
import { browserItem } from "./model";
import { useTextPreview } from "./useTextPreview";

it("aborts a pending preview when the selection changes", async () => {
  let signal: AbortSignal | undefined;
  const first = browserItem(entry("first.txt"));
  const second = browserItem(entry("second.txt"));
  server.use(
    http.get("/api/v1/files/{fileId}/content", async ({ params, request, response }) => {
      if (params.fileId === first.id) {
        signal = request.signal;
        await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return response.untyped(HttpResponse.text(String(params.fileId)));
    }),
  );
  const { result, rerender } = renderHook((item) => useTextPreview(item, 1), { initialProps: first });
  await waitFor(() => expect(signal).toBeDefined());
  rerender(second);
  await waitFor(() => expect(result.current?.content).toBe(second.id));
  expect(signal?.aborted).toBe(true);
});

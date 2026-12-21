import { act, renderHook, waitFor } from "@testing-library/react";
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

it("deduplicates a pending manual retry and aborts it when another text file is selected", async () => {
  const first = browserItem(entry("first.txt"));
  const second = browserItem(entry("second.txt"));
  let firstReads = 0;
  let retrySignal: AbortSignal | undefined;
  server.use(
    http.get("/api/v1/files/{fileId}/content", async ({ params, request, response }) => {
      if (params.fileId === first.id) {
        firstReads++;
        if (firstReads === 1) return response.untyped(new HttpResponse(null, { status: 503 }));
        retrySignal = request.signal;
        await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return response.untyped(HttpResponse.text(String(params.fileId)));
    }),
  );
  const { result, rerender } = renderHook((item) => useTextPreview(item, 1), { initialProps: first });
  await waitFor(() => expect(result.current?.retry).toBeTypeOf("function"));
  act(() => {
    result.current?.retry?.();
    result.current?.retry?.();
  });
  await waitFor(() => expect(retrySignal).toBeDefined());
  expect(firstReads).toBe(2);
  rerender(second);
  await waitFor(() => expect(result.current?.content).toBe(second.id));
  expect(retrySignal?.aborted).toBe(true);
  expect(firstReads).toBe(2);
});

it.each([401, 403, 404])("does not offer retry after a %i response", async (status) => {
  const file = browserItem(entry("text.txt"));
  server.use(
    http.get("/api/v1/files/{fileId}/content", ({ response }) => response.untyped(new HttpResponse(null, { status }))),
  );
  const { result } = renderHook(() => useTextPreview(file, 1));
  await waitFor(() => expect(result.current?.error).toBeTruthy());
  expect(result.current?.retry).toBeUndefined();
});

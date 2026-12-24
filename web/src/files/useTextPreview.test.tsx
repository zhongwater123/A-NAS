import { onlineManager } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { entry } from "../test/handlers/files";
import { http, server } from "../test/server";
import { browserItem, type FileBrowserItem } from "./model";
import { useTextPreview } from "./useTextPreview";

function textFile(name: string): FileBrowserItem {
  const file = entry(name);
  return {
    id: file.id,
    name,
    kind: "file",
    type: "文本",
    detail: "",
    modifiedAt: file.modifiedAt,
    sizeBytes: file.sizeBytes,
    entry: file,
  };
}

it("reads the selected LAN file without an online event and cancels the previous read", async () => {
  const first = textFile("first.txt");
  const second = textFile("second.txt");
  let previous: AbortSignal | undefined;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests: string[] = [];
  server.use(
    http.get("/api/v1/files/{fileId}/content", async ({ params, request, response }) => {
      requests.push(params.fileId);
      if (params.fileId === first.id) {
        previous = request.signal;
        await held;
      }
      return response.untyped(new Response(params.fileId === first.id ? "旧预览" : "当前预览"));
    }),
  );
  const online = onlineManager.isOnline();
  onlineManager.setOnline(false);
  const preview = renderHook(({ item }) => useTextPreview(item, 1), { initialProps: { item: first } });
  try {
    await waitFor(() => expect(previous).toBeDefined());
    preview.rerender({ item: second });
    await waitFor(() => expect(preview.result.current?.content).toBe("当前预览"));
    expect(previous?.aborted).toBe(true);
    expect(requests).toEqual([first.id, second.id]);
  } finally {
    preview.unmount();
    release();
    onlineManager.setOnline(online);
  }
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

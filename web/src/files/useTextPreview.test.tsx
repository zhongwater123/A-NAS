import { onlineManager } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";

import { entry } from "../test/handlers/files";
import { http, server } from "../test/server";
import type { FileBrowserItem } from "./model";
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

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, expect, it, vi } from "vitest";

import { SharesProvider } from "../shares/SharesProvider";
import { downloads, entry, filesHandlers, folder, sharedSpace } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import { transferStore } from "../transfers/store";
import { FilePanel } from "./FilePanel";

const maxBytes = 1024 * 1024;
const tooLarge = "文本超过 1 MiB，请下载后查看完整内容。";
const pre = () => screen.getByRole("complementary", { name: "详细信息" }).querySelector("pre");

afterEach(() => {
  transferStore.reset();
  vi.restoreAllMocks();
});

function renderFiles(entries: ReturnType<typeof entry>[]) {
  localStorage.clear();
  server.use(
    ...filesHandlers({ spaces: [sharedSpace], entries }),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
  );
  const user = userEvent.setup();
  const view = render(
    <SharesProvider userId="user:owner" active={false} onOpen={() => undefined}>
      <FilePanel
        userID="user:owner"
        onIntentHandled={vi.fn()}
        onOpenTransfers={vi.fn()}
        onOpenPhotos={vi.fn()}
        onOpenMedia={vi.fn()}
        onOpenMusic={vi.fn()}
      />
    </SharesProvider>,
  );
  return {
    ...view,
    select: async (name: string) =>
      user.click(await screen.findByRole("row", { name: (label) => label.includes(name) })),
    user,
  };
}

it("stops reading a log that grew after listing without showing a partial preview or starting a download", async () => {
  const log = entry("activity.log");
  const { select, user } = renderFiles([log]);
  const download = downloads([log]);
  const browserDownload = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  const chunk = new Uint8Array(64 * 1024).fill(0x61);
  const logBytes = 16 * maxBytes;
  let produced = 0;
  const canceled = vi.fn();
  const requests: Request[] = [];
  server.use(
    download.handler,
    http.get("/api/v1/files/{fileId}/content", ({ request, response }) => {
      requests.push(request);
      return response.untyped(
        new HttpResponse(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              produced += chunk.byteLength;
              controller.enqueue(chunk);
              if (produced === logBytes) controller.close();
            },
            cancel: canceled,
          }),
        ),
      );
    }),
  );

  await select("activity.log");
  await screen.findByText(tooLarge);
  expect(screen.queryByRole("button", { name: "重试文本预览" })).toBeNull();
  expect(pre()).toBeNull();
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers.has("Range")).toBe(false);
  await waitFor(() => expect(canceled).toHaveBeenCalledTimes(1));
  // MSW's transport can prefetch a few chunks; the rest of the log is not read.
  expect(produced).toBeLessThan(2 * maxBytes);
  expect(download.sent).toEqual([]);
  expect(browserDownload).not.toHaveBeenCalled();

  await user.click(screen.getByRole("button", { name: "下载" }));
  await waitFor(() => expect(browserDownload).toHaveBeenCalledTimes(1));
  expect(download.sent).toEqual([[log.id]]);
});

it("skips directory and already too-large metadata, but accepts an empty file", async () => {
  const empty = entry("empty.txt", { sizeBytes: 0 });
  const { select } = renderFiles([folder("folder.txt"), entry("large.txt", { sizeBytes: maxBytes + 1 }), empty]);
  const requests: string[] = [];
  server.use(
    http.get("/api/v1/files/{fileId}/content", ({ params, response }) => {
      requests.push(params.fileId);
      return response.untyped(new HttpResponse(null, { headers: { "Content-Length": "0" } }));
    }),
  );

  await select("folder.txt");
  await select("large.txt");
  await screen.findByText(tooLarge);
  expect(screen.queryByRole("button", { name: "重试文本预览" })).toBeNull();
  expect(pre()).toBeNull();
  expect(requests).toEqual([]);

  await select("empty.txt");
  await waitFor(() => expect(pre()?.textContent).toBe(""));
  expect(requests).toEqual([empty.id]);
});

it("decodes complete text of exactly 1 MiB, including a split BOM, split Unicode and an incomplete final character", async () => {
  const { select } = renderFiles([entry("exact.txt", { sizeBytes: maxBytes })]);
  const start = new TextEncoder().encode("\uFEFF你好");
  const body = new Uint8Array(maxBytes).fill(0x61);
  body.set(start);
  body.set([0xe2, 0x82], body.length - 2);
  server.use(
    http.get("/api/v1/files/{fileId}/content", ({ response }) =>
      response.untyped(
        new HttpResponse(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of [body.subarray(0, 2), body.subarray(2, 5), body.subarray(5)]) {
                controller.enqueue(chunk);
              }
              controller.close();
            },
          }),
          { headers: { "Content-Length": String(maxBytes) } },
        ),
      ),
    ),
  );

  await select("exact.txt");
  await waitFor(() => expect(pre()?.textContent?.slice(0, 3)).toBe("你好a"));
  expect(pre()?.textContent?.length).toBe(maxBytes - start.length + 1);
  expect(pre()?.textContent?.slice(-2)).toBe("a\uFFFD");
  expect(screen.queryByText(tooLarge)).toBeNull();
});

it("reports a known oversized response without waiting for its body", async () => {
  const { select } = renderFiles([entry("grown.txt")]);
  const canceled = vi.fn();
  server.use(
    http.get("/api/v1/files/{fileId}/content", ({ response }) => {
      let release: (() => void) | undefined;
      return response.untyped(
        new HttpResponse(
          new ReadableStream<Uint8Array>({
            start(controller) {
              // Make the headers and first byte available, but hold the rest.
              controller.enqueue(Uint8Array.of(0x61));
            },
            pull() {
              return new Promise<void>((resolve) => {
                release = resolve;
              });
            },
            cancel() {
              canceled();
              release?.();
            },
          }),
          { headers: { "Content-Length": String(maxBytes + 1) } },
        ),
      );
    }),
  );
  await select("grown.txt");
  await screen.findByText(tooLarge);
  expect(screen.queryByRole("button", { name: "重试文本预览" })).toBeNull();
  expect(pre()).toBeNull();
  await waitFor(() => expect(canceled).toHaveBeenCalledTimes(1));
});

it("does not treat an unsolicited partial response as the complete file", async () => {
  const { select } = renderFiles([entry("partial.txt")]);
  let requests = 0;
  server.use(
    http.get("/api/v1/files/{fileId}/content", ({ response }) => {
      requests += 1;
      return response.untyped(
        HttpResponse.text("a prefix", { status: 206, headers: { "Content-Range": "bytes 0-7/12" } }),
      );
    }),
  );
  await select("partial.txt");
  await screen.findByText("请求失败，请稍后重试");
  expect(pre()).toBeNull();
  expect(requests).toBe(1);
});

it("keeps ordinary read failures visible without displaying the service's body as text", async () => {
  const { select } = renderFiles([entry("missing.txt")]);
  server.use(http.get("/api/v1/files/{fileId}/content", ({ response }) => response(404).json(apiError("not_found"))));
  await select("missing.txt");
  await screen.findByText("请求失败，请稍后重试");
  expect(pre()).toBeNull();
});

it("abandons a preview whose response started when another file is selected", async () => {
  const first = entry("first.txt");
  const second = entry("second.txt");
  const { select } = renderFiles([first, second]);
  let signal: AbortSignal | undefined;
  let release: (() => void) | undefined;
  let pulls = 0;
  const canceled = vi.fn();
  server.use(
    http.get("/api/v1/files/{fileId}/content", ({ params, request, response }) => {
      if (params.fileId === second.id) return response.untyped(HttpResponse.text("now selected"));
      signal = request.signal;
      return response.untyped(
        new HttpResponse(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pulls += 1;
                if (pulls === 1) controller.enqueue(new TextEncoder().encode("prior"));
                else
                  return new Promise<void>((resolve) => {
                    release = resolve;
                  });
              },
              cancel() {
                canceled();
                release?.();
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      );
    }),
  );
  await select("first.txt");
  await waitFor(() => expect(release).toBeDefined());
  expect(pre()).toBeNull();

  await select("second.txt");
  await waitFor(() => expect(pre()?.textContent).toBe("now selected"));
  expect(signal?.aborted).toBe(true);
  await waitFor(() => expect(canceled).toHaveBeenCalledTimes(1));
  expect(pre()?.textContent).toBe("now selected");
  expect(screen.queryByText(tooLarge)).toBeNull();
});

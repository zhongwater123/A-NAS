import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse } from "msw";
import { expect, it, vi } from "vitest";

import type { PickedFile } from "../../../lib/pickedFiles";
import { entry, filesHandlers, folder, ownSpace, sharedSpace, space } from "../../../test/handlers/files";
import { http, server } from "../../../test/server";
import { projectFileKey } from "../../app/localImport";
import { VenusFake } from "../../mocks/fake";
import { NasPicker } from "./NasPicker";

function open(extra: Partial<React.ComponentProps<typeof NasPicker>> = {}) {
  const onPick = vi.fn<(files: PickedFile[]) => void>();
  const onBack = vi.fn();
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <NasPicker {...extra} onBack={onBack} onPick={onPick} />
    </QueryClientProvider>,
  );
  return { ...view, onPick, onBack };
}

async function click(name: string) {
  fireEvent.click(await screen.findByRole("button", { name }));
}

it("browses member folders, skips viewed spaces and reads only selected videos in order", async () => {
  const day = folder("一日游");
  const first = entry("a.mp4", { parentId: day.id });
  const second = entry("b.MOV", { spaceId: ownSpace.id });
  const seen: string[] = [];
  server.use(
    http.get("/api/v1/files/{fileId}/content", ({ params, request, response }) => {
      seen.push(params.fileId);
      expect(request.headers.get("If-Unmodified-Since")).toBe(new Date(first.modifiedAt).toUTCString());
      return response.untyped(HttpResponse.text("123456789012"));
    }),
    ...filesHandlers({
      spaces: [
        sharedSpace,
        ownSpace,
        space("other", { kind: "private", viewing: { grantId: "a", expiresAt: "2028-01-01T00:00:00Z" } }),
      ],
      entries: [
        day,
        first,
        second,
        entry("photo.jpg"),
        entry("empty.mp4", { sizeBytes: 0 }),
        entry("huge.mov", { sizeBytes: 5 * 1024 ** 3 }),
      ],
    }),
  );
  const { onPick } = open();
  await click("共享空间");
  await click("一日游");
  await click(first.name);
  await click("返回上一级");
  await screen.findByText("一日游");
  for (const name of ["photo.jpg", "empty.mp4", "huge.mov"]) expect(screen.queryByText(name)).not.toBeInTheDocument();
  await click("返回上一级");
  await click("个人空间");
  await click(second.name);
  expect(seen).toEqual([]);
  await click("导入所选视频");
  await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
  expect(seen).toEqual([first.id, second.id]);
  expect(onPick.mock.calls[0][0].map(({ file }) => [file.name, file.type, file.lastModified])).toEqual([
    [first.name, "video/mp4", Date.parse(first.modifiedAt)],
    [second.name, "video/quicktime", Date.parse(second.modifiedAt)],
  ]);
});

it("avoids redownloading an attached video and leaves missing originals selectable", async () => {
  const entries = [entry("local.mp4"), entry("missing.mov")];
  const { project } = new VenusFake().create(
    "nas",
    entries.map(({ name, sizeBytes, modifiedAt }) => ({ name, size: sizeBytes, modifiedAt, read: true, duration: 8 })),
  );
  const recoverable = new Set([projectFileKey(project.files[1])]);
  server.use(...filesHandlers({ spaces: [sharedSpace], entries }));
  open({ work: project, recoverable });
  await click("共享空间");
  expect(await screen.findByRole("button", { name: entries[0].name })).toBeDisabled();
  expect(screen.getByRole("button", { name: entries[1].name })).toBeEnabled();
});

it("does not pass a truncated or partial selection and allows a retry", async () => {
  const entries = [entry("a.mp4"), entry("b.mp4")];
  server.use(...filesHandlers({ spaces: [sharedSpace], entries, text: "123" }));
  const { onPick } = open();
  await click("共享空间");
  await click("a.mp4");
  await click("b.mp4");
  await click("导入所选视频");
  expect(await screen.findByRole("alert")).toHaveTextContent("a.mp4");
  expect(onPick).not.toHaveBeenCalled();
  server.use(...filesHandlers({ spaces: [sharedSpace], entries, text: "123456789012" }));
  await click("重试读取");
  await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
});

it("uses only available storage, paginates and lets the member return to local import", async () => {
  const entries = Array.from({ length: 31 }, (_, i) => entry("clip" + i + ".mov"));
  server.use(...filesHandlers({ spaces: [sharedSpace], entries }));
  const { onBack } = open();
  await click("共享空间");
  await click("下一页");
  await click("clip30.mov");
  await click("上一页");
  await click("返回上一级");
  await click("返回导入方式");
  expect(onBack).toHaveBeenCalledOnce();
});

it("shows a usable empty state if the trial has no NAS space", async () => {
  server.use(...filesHandlers());
  open();
  await screen.findByText(/暂无可用的 NAS/);
  expect(screen.getByRole("button", { name: "导入所选视频" })).toBeDisabled();
});

it.each(["cancel", "close"])("aborts an in-flight read on %s", async (action) => {
  let signal: AbortSignal | undefined;
  server.use(
    http.get("/api/v1/files/{fileId}/content", async ({ request, response }) => {
      signal = request.signal;
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
      return response.untyped(HttpResponse.text("123456789012"));
    }),
    ...filesHandlers({ spaces: [sharedSpace], entries: [entry("sea.mp4")] }),
  );
  const { onPick, unmount } = open();
  await click("共享空间");
  await click("sea.mp4");
  await click("导入所选视频");
  await waitFor(() => expect(signal).toBeDefined());
  if (action === "cancel") await click("取消读取");
  else unmount();
  await waitFor(() => expect(signal?.aborted).toBe(true));
  expect(onPick).not.toHaveBeenCalled();
});

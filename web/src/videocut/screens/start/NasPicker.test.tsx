import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse } from "msw";
import { expect, it, vi } from "vitest";

import { entry, filesHandlers, folder, ownSpace, sharedSpace, space } from "../../../test/handlers/files";
import { apiError, http, server } from "../../../test/server";
import { projectFileKey } from "../../app/localImport";
import type { NasVideo } from "../../app/nas";
import { VenusFake } from "../../mocks/fake";
import { NasPicker } from "./NasPicker";

function open(extra: Partial<React.ComponentProps<typeof NasPicker>> = {}) {
  const onPick = vi.fn<(videos: NasVideo[]) => Promise<void>>().mockResolvedValue(undefined);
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

const video = (assetId: string) => ({ assetId, duration: 8, width: 1920, height: 1080 });

it("excludes hidden files before pagination and registers only the selected originals", async () => {
  const sidecars = Array.from({ length: 107 }, (_, i) => entry(`._视频-${i}.MOV`, { sizeBytes: 4096 }));
  const originals = Array.from({ length: 33 }, (_, i) => entry(`视频-${i + 1}.MOV`));
  const seen: string[] = [];
  server.use(
    http.post("/api/v1/photos/nas-videos", async ({ request, response }) => {
      const body = await request.json();
      seen.push(body.name);
      return response(200).json(video("ref:" + body.entryId));
    }),
    ...filesHandlers({
      spaces: [sharedSpace],
      entries: [...sidecars, entry(".hidden.mp4"), ...originals],
    }),
  );
  const { onPick } = open();
  await click("共享空间");
  await screen.findByText("1 / 2");
  expect(screen.queryByRole("button", { name: /^\./ })).not.toBeInTheDocument();
  await click("视频-2.MOV");
  await click("下一页");
  await click("视频-33.MOV");
  await click("导入所选视频");
  await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
  expect(seen).toEqual(["视频-2.MOV", "视频-33.MOV"]);
});

it("explains a rejected file name in the NAS picker", async () => {
  server.use(
    http.post("/api/v1/photos/nas-videos", ({ response }) => response(422).json(apiError("validation_failed"))),
    ...filesHandlers({ spaces: [sharedSpace], entries: [entry("clip.mov")] }),
  );
  const { onPick } = open();
  await click("共享空间");
  await click("clip.mov");
  await click("导入所选视频");
  expect(await screen.findByRole("alert")).toHaveTextContent("文件名不符合要求，请重新选择视频原片");
  expect(onPick).not.toHaveBeenCalled();
});

it("registers only the selected videos in order without fetching any original", async () => {
  const day = folder("一日游");
  const first = entry("a.mp4", { parentId: day.id });
  const second = entry("b.MOV", { spaceId: ownSpace.id });
  const seen: unknown[] = [];
  const downloads = vi.fn();
  server.use(
    http.post("/api/v1/photos/nas-videos", async ({ request, response }) => {
      const body = await request.json();
      seen.push(body);
      return response(200).json(video("ref:" + body.entryId));
    }),
    http.get("/api/v1/files/{fileId}/content", () => {
      downloads();
      return HttpResponse.error();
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
  expect(seen).toEqual(
    [first, second].map((f) => ({ entryId: f.id, name: f.name, size: f.sizeBytes, modifiedAt: f.modifiedAt })),
  );
  expect(downloads).not.toHaveBeenCalled();
  expect(onPick.mock.calls[0][0].map(({ file }) => [file.name, file.nasAssetId, file.read])).toEqual([
    [first.name, "ref:" + first.id, true],
    [second.name, "ref:" + second.id, true],
  ]);
});

it("disables an attached video and leaves missing originals selectable", async () => {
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

it("never commits a partial batch when a source disappears and allows retry", async () => {
  const entries = [entry("a.mp4"), entry("b.mp4")];
  let missing = true;
  server.use(
    http.post("/api/v1/photos/nas-videos", async ({ request, response }) => {
      const body = await request.json();
      if (missing && body.entryId === entries[1].id) return HttpResponse.error();
      return response(200).json(video("ref:" + body.entryId));
    }),
    ...filesHandlers({ spaces: [sharedSpace], entries }),
  );
  const { onPick } = open();
  await click("共享空间");
  await click("a.mp4");
  await click("b.mp4");
  await click("导入所选视频");
  expect(await screen.findByRole("alert")).toHaveTextContent("b.mp4");
  expect(onPick).not.toHaveBeenCalled();
  missing = false;
  await click("重试读取");
  await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
  expect(onPick.mock.calls[0][0]).toHaveLength(2);
});

it("does not fall back to file content when the server has no direct reference route", async () => {
  const downloads = vi.fn();
  server.use(
    http.post("/api/v1/photos/nas-videos", ({ response }) => response.untyped(new HttpResponse(null, { status: 404 }))),
    http.get("/api/v1/files/{fileId}/content", () => {
      downloads();
      return HttpResponse.error();
    }),
    ...filesHandlers({ spaces: [sharedSpace], entries: [entry("old.mp4")] }),
  );
  const { onPick } = open();
  await click("共享空间");
  await click("old.mp4");
  await click("导入所选视频");
  expect(await screen.findByRole("alert")).toHaveTextContent("old.mp4");
  expect(downloads).not.toHaveBeenCalled();
  expect(onPick).not.toHaveBeenCalled();
});

it("reports a missing or revoked NAS original without disclosing the reason", async () => {
  server.use(
    http.post("/api/v1/photos/nas-videos", ({ response }) => response(404).json(apiError("not_found"))),
    ...filesHandlers({ spaces: [sharedSpace], entries: [entry("removed.mov")] }),
  );
  const { onPick } = open();
  await click("共享空间");
  await click("removed.mov");
  await click("导入所选视频");
  expect(await screen.findByRole("alert")).toHaveTextContent("原片已移动、已删除或当前无法访问");
  expect(onPick).not.toHaveBeenCalled();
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
    http.post("/api/v1/photos/nas-videos", async ({ request, response }) => {
      signal = request.signal;
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
      return response(200).json(video("ref"));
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

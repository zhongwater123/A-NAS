import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { FileEntry } from "../api.generated";
import { onRestored, onTrashed } from "../files/changes";
import { answerRestores, hoursAgo, liveDocs, personal, shared } from "../test/backupCenter";
import { deferred } from "../test/deferred";
import { backupHandlers } from "../test/handlers/backup";
import { entry, filesHandlers } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import type { SnapshotMatch } from "./api";
import { VersionsDialog } from "./VersionsDialog";

const file = entry("计划.docx", {
  spaceId: personal.id,
  parentId: liveDocs.id,
  sizeBytes: 2048,
  modifiedAt: hoursAgo(2),
});
const back: FileEntry = { ...file, id: "file:restored", sizeBytes: 1024, modifiedAt: hoursAgo(40) };
// What the snapshots hold of the file: it as it is now, and as it was 40 hours ago.
const history = (overrides: Partial<SnapshotMatch> = {}, now = true): SnapshotMatch => ({
  path: "文档/计划.docx",
  name: file.name,
  kind: "file",
  inSpace: true,
  versions: [
    {
      snapshotId: "snapshot:nightly",
      snapshotName: "定时快照 2026-10-12 11:00",
      origin: "scheduled",
      createdAt: hoursAgo(1),
      entryId: "entry:now",
      sizeBytes: 2048,
      modifiedAt: file.modifiedAt,
      snapshots: 1,
      oldestAt: hoursAgo(1),
      current: now,
    },
    {
      snapshotId: "snapshot:manual",
      snapshotName: "交付前",
      origin: "manual",
      createdAt: hoursAgo(30),
      entryId: "entry:before",
      sizeBytes: 1024,
      modifiedAt: hoursAgo(40),
      snapshots: 2,
      oldestAt: hoursAgo(90),
      current: !now,
    },
  ],
  ...overrides,
});

const refuse = (status: number, code: string) => HttpResponse.json(apiError(code), { status });

// open shows the history of the file, by file id as versions has it, over a
// folder that holds entries. heard is what the other windows are told.
function open({ versions = (_id: string) => history(), entries = [file, liveDocs] } = {}) {
  server.use(...filesHandlers({ entries }), ...backupHandlers({ versions }));
  const heard = { restored: vi.fn(), trashed: vi.fn() };
  onTestFinished(onRestored(heard.restored));
  onTestFinished(onTrashed(heard.trashed));
  const show = (shown: FileEntry) => (
    <VersionsDialog file={shown} space={personal} folders={["文档"]} onClose={() => undefined} />
  );
  const { rerender } = render(show(file));
  const dialog = within(screen.getByRole("dialog", { name: "历史版本" }));
  const user = userEvent.setup();
  const choose = async () => {
    await user.click(await dialog.findByRole("button", { name: "还原到 10月10日 20:00 的版本" }));
    return within(screen.getByRole("dialog", { name: "还原到这个版本？" }));
  };
  const putBack = async () => user.click((await choose()).getByRole("button", { name: "还原" }));
  return { user, dialog, heard, choose, putBack, swap: (next: FileEntry) => rerender(show(next)) };
}

describe("the versions of a file", () => {
  it("lists what each version is and lets it be downloaded", async () => {
    const { dialog } = open();
    const [now, before] = await dialog.findAllByRole("listitem");
    expect(dialog.getByText("个人空间 / 文档 · 现在 2.0 KiB，修改于 今天 10:00")).toBeVisible();
    expect(now).toHaveTextContent("修改于 今天 10:00 · 2.0 KiB当前版本保存在定时快照 · 今天 11:00另存一份");
    expect(before).toHaveTextContent(
      "修改于 10月10日 20:00 · 1.0 KiB保存在 2 份快照中 · 10月8日 周四 至 昨天另存一份还原",
    );
    const link = within(before).getByRole("link", { name: "下载 10月10日 20:00 的版本" });
    expect(link).toHaveAttribute("href", "/api/v1/snapshots/snapshot%3Amanual/entries/entry%3Abefore/content");
    expect(link).toHaveAttribute("download", "计划.docx");
  });

  it("says when no snapshot has the file yet", async () => {
    const { dialog } = open({ versions: () => history({ versions: [] }) });
    expect(await dialog.findByText("快照里还没有这个文件")).toBeVisible();
  });

  it.each([
    [503, "volume_unavailable", "数据卷当前不可用，请检查存储状态后重试", true],
    [0, "network", "网络连接中断，请检查网络后重试", true],
    [403, "forbidden", "没有权限执行这项操作", false],
    [404, "not_found", "快照或文件已不存在，请刷新后重试", false],
  ])("says why it cannot read them (%i %s) and offers a retry if that can help", async (status, code, why, again) => {
    let failed = false;
    const { user, dialog } = open();
    server.use(
      http.get("/api/v1/files/{fileId}/versions", ({ response }) => {
        if (failed) return;
        failed = true;
        return response.untyped(status ? refuse(status, code) : HttpResponse.error());
      }),
    );
    expect(await dialog.findByRole("alert")).toHaveTextContent(why);
    const retry = dialog.queryByRole("button", { name: "重试" });
    if (!again) return expect(retry).toBeNull();
    await user.click(retry!);
    expect(await dialog.findByRole("list", { name: "版本" })).toBeVisible();
  });
});

describe("putting a version back", () => {
  it("replaces the file and shows where it is and which version it is now", async () => {
    const sent = answerRestores(() => back);
    // The folder was renamed after the history was opened.
    const { dialog, heard, choose, user } = open({
      versions: (id) => (id === file.id ? history() : history({ path: "归档/计划.docx" }, false)),
    });
    const confirm = await choose();
    expect(
      confirm.getByText(
        "“计划.docx”会换成 10月10日 20:00 的版本（1.0 KiB）。现在的文件会移到回收站，30 天内可以恢复。",
      ),
    ).toBeVisible();
    expect(sent).toEqual([]);
    await user.click(confirm.getByRole("button", { name: "还原" }));
    expect(await dialog.findByText("已还原到 10月10日 20:00 的版本：“个人空间 / 归档 / 计划.docx”。")).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "还原到这个版本？" })).toBeNull();
    expect(sent).toEqual([
      {
        snapshotId: "snapshot:manual",
        entryId: "entry:before",
        body: { parentId: liveDocs.id, name: "计划.docx", replace: true },
      },
    ]);
    expect(heard.restored.mock.calls).toEqual([[personal.id]]);
    expect(heard.trashed).toHaveBeenCalledOnce();
    expect(await dialog.findByText(/^个人空间 \/ 归档 · 现在 1.0 KiB/)).toBeVisible();
    expect(within(dialog.getAllByRole("listitem")[1]).getByText("当前版本")).toBeVisible();
  });

  it.each([
    ["the file another program wrote there", [{ ...file, id: "file:new", sizeBytes: 3072 }], /现在 3.0 KiB/],
    ["that nothing is left there", [], "原位置已没有这个文件，请关闭后从文件管理重新打开历史版本。"],
  ])("says when the version was saved beside the original place, and shows %s", async (_, entries, original) => {
    const copy = { ...back, name: "计划 (1).docx" };
    answerRestores(() => copy);
    const versions = (id: string) =>
      id === file.id
        ? history()
        : history({ path: id === copy.id ? "文档/计划 (1).docx" : "文档/计划.docx", versions: [] });
    const { dialog, putBack } = open({ versions, entries });
    await putBack();
    expect(await dialog.findByText("未在原位置还原，已另存为“个人空间 / 文档 / 计划 (1).docx”。")).toBeVisible();
    expect(await dialog.findByText(original)).toBeVisible();
    // Neither the size nor the history of the file that was replaced.
    expect(dialog.queryByText(/现在 2.0 KiB/)).toBeNull();
    expect(dialog.queryByRole("list", { name: "版本" })).toBeNull();
  });

  it("still says that the file is back when its history cannot be read afterwards", async () => {
    answerRestores(() => back);
    const { dialog, putBack } = open();
    await dialog.findByRole("list", { name: "版本" });
    server.use(http.get("/api/v1/files/{fileId}/versions", () => HttpResponse.error()));
    await putBack();
    expect(await dialog.findByText("已还原到 10月10日 20:00 的版本：“计划.docx”。")).toBeVisible();
    expect(await dialog.findByText("暂时无法读取已还原文件的位置和历史版本。")).toBeVisible();
  });

  it("keeps the confirmation when the request was refused before anything was written", async () => {
    answerRestores(() => refuse(403, "csrf_failed"));
    const { user, dialog, choose } = open();
    const confirm = await choose();
    await user.click(confirm.getByRole("button", { name: "还原" }));
    expect(await confirm.findByRole("alert")).toHaveTextContent("登录状态已变化，请刷新页面后重试");
    expect(confirm.getByRole("button", { name: "还原" })).toBeEnabled();
    expect(dialog.queryByText(/还原结果未确认/)).toBeNull();
  });

  it("drops the confirmation when another file's history is opened", async () => {
    const { choose, swap } = open();
    await choose();
    swap({ ...file, id: "file:later", name: "后续计划.docx" });
    expect(screen.queryByRole("dialog", { name: "还原到这个版本？" })).toBeNull();
    expect(screen.getByText("后续计划.docx")).toBeVisible();
  });
});

describe("a version whose result is not known", () => {
  const saved = (change: object) => HttpResponse.json({ ...back, ...change }, { status: 201 });

  it.each([
    ["a lost connection", () => HttpResponse.error(), ""],
    ["a refusal that can come halfway", () => refuse(409, "name_conflict"), "目标位置已有同名项目。"],
    ["an invalid entry", () => saved({ modifiedAt: "2026-02-30T12:00:00Z" }), ""],
    ["a folder", () => saved({ kind: "directory" }), ""],
    ["another folder's entry", () => saved({ parentId: "file:archive" }), ""],
    ["another space's entry", () => saved({ spaceId: shared.id }), ""],
    ["the old file", () => saved({ id: file.id }), ""],
  ])("is not called restored after %s", async (_, answer, hint) => {
    answerRestores(answer);
    const { dialog, heard, putBack } = open();
    await putBack();
    const text = `还原结果未确认。${hint}刷新只显示原位置目前的情况，不能确认这次是否还原。`;
    expect((await dialog.findByText(/还原结果未确认/)).textContent).toBe(text);
    expect(dialog.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "还原到这个版本？" })).toBeNull();
    // What was read before no longer says what is there.
    expect(dialog.queryByText(/现在 2.0 KiB/)).toBeNull();
    expect(dialog.queryByRole("button", { name: /^还原到/ })).toBeNull();
    expect(heard.restored).not.toHaveBeenCalled();
    expect(heard.trashed).not.toHaveBeenCalled();
  });

  it("is chosen again only from the history read anew, which does not settle the first try", async () => {
    const sent = answerRestores(() => HttpResponse.error());
    const entries = [file];
    const { user, dialog, choose, putBack } = open({ entries });
    await putBack();
    entries[0] = { ...file, sizeBytes: 3072 };
    await user.click(await dialog.findByRole("button", { name: "刷新原位置" }));
    expect(await dialog.findByText(/现在 3.0 KiB/)).toBeVisible();
    expect(dialog.getByText(/还原结果未确认/)).toBeVisible();
    expect(sent).toHaveLength(1);
    const confirm = await choose();
    await user.click(confirm.getByRole("button", { name: "取消" }));
    expect(dialog.getByRole("button", { name: "刷新原位置" })).toBeEnabled();
  });

  const moved = "原位置已没有原来的文件，或它的位置已变化。请关闭后从文件管理重新打开历史版本。";
  it.each<[string, { entries?: FileEntry[]; path?: string }, string]>([
    ["no file", { entries: [] }, moved],
    ["another file of that name", { entries: [{ ...file, id: "file:another" }] }, moved],
    ["the folder renamed", { path: "归档/计划.docx" }, moved],
    ["nothing, as the folder cannot be read", {}, "无法刷新原文件的历史版本：网络连接中断，请检查网络后重试"],
  ])("cannot be tried again when the new reading finds %s", async (_, found, why) => {
    answerRestores(() => HttpResponse.error());
    let path = "文档/计划.docx";
    const { user, dialog, putBack } = open({ versions: () => history({ path }), entries: found.entries ?? [file] });
    await putBack();
    if (found.path) path = found.path;
    else if (!found.entries) server.use(http.get("/api/v1/spaces/{spaceId}/entries", () => HttpResponse.error()));
    await user.click(await dialog.findByRole("button", { name: "刷新原位置" }));
    expect(await dialog.findByText(why)).toBeVisible();
    expect(dialog.getByText(/还原结果未确认/)).toBeVisible();
    expect(dialog.queryByRole("button", { name: /^还原到/ })).toBeNull();
    expect(dialog.getByRole("button", { name: "刷新原位置" })).toBeEnabled();
  });
});

it("saves a version beside the file under a new name, and waits for the result", async () => {
  const held = deferred();
  const sent = answerRestores(({ body }) => held.promise.then(() => ({ ...back, name: body.name })));
  const { user, dialog, heard } = open();
  await user.click(await dialog.findByRole("button", { name: "把 10月10日 20:00 的版本另存一份" }));
  const copy = within(screen.getByRole("dialog", { name: "恢复文件" }));
  const name = "计划 (恢复 10-12 12.00).docx";
  expect(copy.getByRole("textbox", { name: "恢复后的名称" })).toHaveValue(name);
  expect(await copy.findByText("个人空间 / 文档")).toBeVisible();
  const submit = copy.getByRole("button", { name: "恢复" });
  await waitFor(() => expect(submit).toBeEnabled());
  // Closing 历史版本 would lose the result of a copy left to the background, so
  // a slow one keeps its dialog.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    fireEvent.click(submit);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(copy.getByRole("button", { name: "正在恢复…" })).toBeDisabled();
    expect(copy.queryByRole("button", { name: "在后台继续" })).toBeNull();
  } finally {
    vi.useRealTimers();
    held.resolve();
  }
  expect(await dialog.findByText(`已另存为“${name}”。`)).toBeVisible();
  expect(screen.queryByRole("dialog", { name: "恢复文件" })).toBeNull();
  expect(sent).toEqual([
    { snapshotId: "snapshot:manual", entryId: "entry:before", body: { parentId: liveDocs.id, name } },
  ]);
  expect(heard.restored.mock.calls).toEqual([[personal.id]]);
});

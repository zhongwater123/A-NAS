import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect, it, vi } from "vitest";

import type { SnapshotRestore } from "../api.generated";
import { entry, folder, sharedSpace } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import { RestoreDialog } from "./RestoreDialog";

const child = folder("归档");
const other = folder("验收");
const snapshot = { id: "snapshot:1", name: "十月归档", createdAt: "2026-10-15T08:00:00Z" };
const file = { id: "entry:1", name: "清单.bin", kind: "file" as const };

function setup(childRead: (id: string) => Promise<Response>) {
  const sent: SnapshotRestore[] = [];
  const reads: string[] = [];
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", async ({ query, response }) => {
      const id = query.get("parentId") ?? "";
      reads.push(id);
      if (!id) return response(200).json({ items: [child, other] });
      return response.untyped(await childRead(id));
    }),
    http.post("/api/v1/snapshots/{snapshotId}/entries/{entryId}/restore", async ({ request, response }) => {
      const payload = await request.json();
      sent.push(payload);
      return response(201).json(entry(payload.name, { parentId: payload.parentId }));
    }),
  );
  const closed = vi.fn();
  const restored = vi.fn();
  render(
    <RestoreDialog
      request={{ space: sharedSpace, snapshot, entry: file, folders: [] }}
      onClose={closed}
      onBackground={vi.fn()}
      onRestored={restored}
      onFailed={vi.fn()}
    />,
  );
  return { dialog: within(screen.getByRole("dialog", { name: "恢复文件" })), reads, sent, closed, restored };
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it("does not submit the earlier location while choosing a folder; folding the picker keeps the prior choice", async () => {
  const { dialog, sent, restored } = setup(async () => HttpResponse.json({ items: [] }));
  const user = userEvent.setup();
  const submit = dialog.getByRole("button", { name: "恢复" });
  await waitFor(() => expect(submit).toBeEnabled());
  await user.click(dialog.getByRole("button", { name: "更改" }));
  const picker = await dialog.findByRole("group", { name: "选择恢复位置" });
  expect(submit).toBeDisabled();
  const form = dialog.getByRole("textbox", { name: "恢复后的名称" }).closest("form")!;
  await act(() => {
    fireEvent.submit(form);
  });
  expect(sent).toHaveLength(0);
  await user.click(dialog.getByRole("button", { name: "收起" }));
  expect(picker).not.toBeInTheDocument();
  await waitFor(() => expect(submit).toBeEnabled());
  await user.click(submit);
  await waitFor(() => expect(restored).toHaveBeenCalledOnce());
  expect(sent).toEqual([{ parentId: "", name: file.name }]);
});

it("only confirms the exact child after retrying its failed read in place", async () => {
  const first = deferred();
  let childReads = 0;
  const { dialog, reads, sent, restored } = setup(async (id) => {
    if (id === child.id && ++childReads === 1) {
      await first.promise;
      return HttpResponse.json(apiError("unavailable"), { status: 503 });
    }
    return HttpResponse.json({ items: [] });
  });
  const user = userEvent.setup();
  const submit = dialog.getByRole("button", { name: "恢复" });
  await waitFor(() => expect(submit).toBeEnabled());
  await user.type(dialog.getByRole("textbox", { name: "恢复后的名称" }), ".新");
  await user.click(dialog.getByRole("button", { name: "更改" }));
  const picker = within(await dialog.findByRole("group", { name: "选择恢复位置" }));
  try {
    await user.click(await picker.findByRole("button", { name: child.name }));
    await waitFor(() => expect(childReads).toBe(1));
    const select = picker.getByRole("button", { name: "恢复到这里" });
    expect(select).toBeDisabled();
    await act(() => first.release());
    await picker.findByRole("alert");
    expect(select).toBeDisabled();
    expect(picker.getByRole("navigation", { name: "当前位置" })).toHaveTextContent(child.name);
    const before = reads.length;
    await user.click(picker.getByRole("button", { name: "重试读取此文件夹" }));
    await waitFor(() => expect(select).toBeEnabled());
    expect(reads.slice(before)).toEqual([child.id]);
    expect(sent).toHaveLength(0);
    expect(submit).toBeDisabled();
    await user.click(select);
    await waitFor(() => expect(submit).toBeEnabled());
    expect(dialog.getByRole("textbox", { name: "恢复后的名称" })).toHaveValue(file.name + ".新");
    await user.click(submit);
    await waitFor(() => expect(restored).toHaveBeenCalledOnce());
    expect(sent).toEqual([{ parentId: child.id, name: file.name + ".新" }]);
  } finally {
    first.release();
  }
});

it("ignores an older folder read after navigation and does not grant a denied folder", async () => {
  const held = deferred();
  const { dialog, reads, sent } = setup(async (id) => {
    if (id === child.id) {
      await held.promise;
      return HttpResponse.json({ items: [folder("迟到的子文件夹")] });
    }
    return HttpResponse.json(apiError("forbidden"), { status: 403 });
  });
  const user = userEvent.setup();
  const submit = dialog.getByRole("button", { name: "恢复" });
  await waitFor(() => expect(submit).toBeEnabled());
  await user.click(dialog.getByRole("button", { name: "更改" }));
  const picker = within(await dialog.findByRole("group", { name: "选择恢复位置" }));
  try {
    await user.click(await picker.findByRole("button", { name: child.name }));
    await waitFor(() => expect(reads).toContain(child.id));
    await user.click(picker.getByRole("button", { name: "上一级" }));
    await user.click(await picker.findByRole("button", { name: other.name }));
    await picker.findByRole("alert");
    await act(() => held.release());
    expect(picker.getByRole("navigation", { name: "当前位置" })).toHaveTextContent(other.name);
    expect(picker.getByRole("button", { name: "恢复到这里" })).toBeDisabled();
    expect(picker.queryByRole("button", { name: "重试读取此文件夹" })).not.toBeInTheDocument();
    expect(picker.queryByText("迟到的子文件夹")).not.toBeInTheDocument();
    expect(submit).toBeDisabled();
    expect(sent).toHaveLength(0);
  } finally {
    held.release();
  }
});

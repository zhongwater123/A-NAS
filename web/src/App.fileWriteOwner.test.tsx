import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, expect, it } from "vitest";

import App from "./App";
import { deferred } from "./test/deferred";
import { entry, filesHandlers, folder, sharedSpace } from "./test/handlers/files";
import { serveDesktop } from "./test/handlers/shell";
import { trashItem } from "./test/handlers/trash";
import { http, server } from "./test/server";
import { transferStore } from "./transfers/store";

const original = entry("原文件.bin", { id: "file:original" });
const second = folder("另一个目录", { id: "dir:second" });
const other = entry("目录内.bin", { id: "file:other", parentId: second.id });
const keep = entry("无关文件.bin", { id: "file:keep" });
const reset = () => [original, second, other, keep];
afterEach(() => {
  transferStore.reset();
  localStorage.clear();
});

async function open(entries: ReturnType<typeof reset>, reads: string[]) {
  serveDesktop();
  server.use(...filesHandlers({ spaces: [sharedSpace], entries, onList: (_, parent) => reads.push(parent) }));
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "打开文件管理" }));
  const files = within(await screen.findByRole("dialog", { name: "文件管理" }));
  const row = (name: RegExp) => files.findByRole("row", { name });
  return { user, files, row };
}

it.each(["return-before", "return-after"] as const)(
  "keeps the retired rename dialog out but reads the real origin after an applied malformed receipt: %s",
  async (when) => {
    const entries = reset();
    const reads: string[] = [];
    const writes: string[] = [];
    const { promise: held, resolve: release } = deferred();
    const { user, files, row } = await open(entries, reads);
    server.use(
      http.patch("/api/v1/files/{fileId}", async ({ request, params, response }) => {
        const body = await request.json();
        writes.push(params.fileId);
        await held;
        entries[0] = { ...original, name: body.name };
        return response.untyped(HttpResponse.json({}, { status: 200 }));
      }),
    );
    try {
      await user.click(await row(/原文件\.bin/));
      await user.click(files.getByRole("button", { name: "重命名" }));
      const form = within(files.getByRole("form", { name: "重命名 原文件.bin" }));
      await user.clear(form.getByLabelText("新名称"));
      await user.type(form.getByLabelText("新名称"), "新文件名.bin");
      await user.click(form.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(writes).toEqual([original.id]));
      await user.dblClick(await row(/另一个目录/));
      await user.click(await row(/目录内\.bin/));
      if (when === "return-before") {
        await user.click(files.getByRole("button", { name: "向上一级" }));
        await user.click(await row(/无关文件\.bin/));
      }
      await act(async () => release());
      await waitFor(() => expect(files.queryByText(/正在重命名/)).toBeNull());
      expect(files.queryByRole("form", { name: /重命名/ })).toBeNull();
      expect(files.queryByRole("alert", { name: "重命名结果" })).toBeNull();
      if (when === "return-after") {
        expect(await row(/目录内\.bin/)).toHaveAttribute("aria-selected", "true");
        expect(reads).toEqual(["", second.id]);
        await user.click(files.getByRole("button", { name: "向上一级" }));
      }
      expect(await row(/新文件名\.bin/)).toBeVisible();
      expect(files.queryByRole("row", { name: /原文件\.bin/ })).toBeNull();
      expect(reads).toEqual(when === "return-before" ? ["", second.id, "", ""] : ["", second.id, ""]);
      if (when === "return-before") expect(await row(/无关文件\.bin/)).toHaveAttribute("aria-selected", "true");
      expect(writes).toEqual([original.id]);
    } finally {
      release();
    }
  },
);

it.each(["confirmed", "unknown"] as const)(
  "does not clear a newly selected row in another folder when a %s old deletion settles",
  async (outcome) => {
    const entries = reset();
    const reads: string[] = [];
    const writes: string[] = [];
    const { promise: held, resolve: release } = deferred();
    const { user, files, row } = await open(entries, reads);
    server.use(
      http.delete("/api/v1/files/{fileId}", async ({ params, response }) => {
        writes.push(params.fileId);
        await held;
        entries.splice(0, 1);
        return outcome === "confirmed"
          ? response(200).json(trashItem(original.name, { entryId: original.id, spaceId: sharedSpace.id }))
          : response.untyped(HttpResponse.error());
      }),
    );
    try {
      await user.click(await row(/原文件\.bin/));
      await user.click(files.getByRole("button", { name: "删除" }));
      await user.click(
        within(files.getByRole("alertdialog", { name: "移到回收站？" })).getByRole("button", { name: "移到回收站" }),
      );
      await waitFor(() => expect(writes).toEqual([original.id]));
      await user.dblClick(await row(/另一个目录/));
      const selected = await row(/目录内\.bin/);
      await user.click(selected);
      expect(selected).toHaveAttribute("aria-selected", "true");
      await act(async () => release());
      await waitFor(() => expect(files.queryByText(/正在移动/)).toBeNull());
      expect(await row(/目录内\.bin/)).toHaveAttribute("aria-selected", "true");
      expect(files.queryByRole("alert", { name: "移到回收站结果" })).toBeNull();
      expect(writes).toEqual([original.id]);
      await user.click(files.getByRole("button", { name: "向上一级" }));
      expect(await row(/无关文件\.bin/)).toBeVisible();
      expect(files.queryByRole("row", { name: /原文件\.bin/ })).toBeNull();
      if (outcome === "unknown")
        expect(files.getByRole("alert", { name: "移到回收站结果" })).toHaveTextContent("结果未确认");
    } finally {
      release();
    }
  },
);

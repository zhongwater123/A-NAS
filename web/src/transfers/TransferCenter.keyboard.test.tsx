import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";

import { deferred } from "../test/deferred";
import { transfer, transfersHandlers } from "../test/handlers/transfers";
import { apiError, http, server } from "../test/server";
import { transferStore } from "./store";
import { TransferCenter } from "./TransferCenter";

afterEach(() => transferStore.reset());

function open() {
  transferStore.attach("user:fixture");
  render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />);
}

it("navigates history filters as a single keyboard stop and updates the visible records", async () => {
  const transfers = transfersHandlers(() => [
    transfer({ name: "download.txt" }),
    transfer({ id: "upload-2", direction: "upload", name: "upload.txt", contentUrl: undefined }),
  ]);
  server.use(...transfers.handlers);
  open();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /传输记录/ }));
  expect(await screen.findByText("download.txt")).toBeVisible();
  const all = screen.getByRole("radio", { name: "全部" });
  const upload = screen.getByRole("radio", { name: "上传" });
  const download = screen.getByRole("radio", { name: "下载" });
  const unfinished = screen.getByRole("radio", { name: "失败与取消" });
  all.focus();
  await user.keyboard("{ArrowRight}");
  expect(upload).toHaveFocus();
  expect(upload).toHaveAttribute("aria-checked", "true");
  expect(screen.queryByText("download.txt")).not.toBeInTheDocument();
  expect(screen.getByText("upload.txt")).toBeVisible();
  await user.keyboard("{End}");
  expect(unfinished).toHaveFocus();
  await user.keyboard("{ArrowRight}");
  expect(all).toHaveFocus();
  await user.keyboard("{ArrowLeft}");
  expect(unfinished).toHaveFocus();
  await user.keyboard("{Home}");
  expect(all).toHaveFocus();
  await user.keyboard("{Control>}{ArrowRight}{/Control}");
  expect(all).toHaveFocus();
  expect([upload, download, unfinished].map((item) => item.tabIndex)).toEqual([-1, -1, -1]);
  await user.tab();
  expect(upload).not.toHaveFocus();
  expect(download).not.toHaveFocus();
  expect(unfinished).not.toHaveFocus();
  expect(transfers.sent).toEqual([]);
});

it("returns focus to the persistent heading when a focused retry retires", async () => {
  const transfers = transfersHandlers();
  const recovery = deferred();
  let reads = 0;
  server.use(...transfers.handlers);
  server.use(
    http.get("/api/v1/transfers", async ({ response }) => {
      if (++reads === 1) return response(503).json(apiError("unavailable"));
      await recovery.promise;
      return response(200).json({ items: [] });
    }),
  );
  open();
  const user = userEvent.setup();
  try {
    const retry = await screen.findByRole("button", { name: "重试读取" });
    retry.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(reads).toBe(2));
    recovery.resolve();
    expect(await screen.findByText("全部完成")).toBeVisible();
    expect(screen.getByRole("heading", { name: "正在传输" })).toHaveFocus();
    expect(transfers.sent).toEqual([]);
  } finally {
    recovery.resolve();
  }
});

it("does not reclaim focus moved elsewhere during a history list retry", async () => {
  const transfers = transfersHandlers();
  const recovery = deferred();
  let reads = 0;
  server.use(...transfers.handlers);
  server.use(
    http.get("/api/v1/transfers", async ({ response }) => {
      if (++reads === 1) return response(503).json(apiError("unavailable"));
      await recovery.promise;
      return response(200).json({ items: [] });
    }),
  );
  open();
  const user = userEvent.setup();
  try {
    const retry = await screen.findByRole("button", { name: "重试读取" });
    await user.click(screen.getByRole("button", { name: "传输记录" }));
    retry.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(reads).toBe(2));
    const elsewhere = screen.getByRole("button", { name: "下载" });
    elsewhere.focus();
    recovery.resolve();
    expect(await screen.findByText("还没有传输记录")).toBeVisible();
    expect(elsewhere).toHaveFocus();
    expect(transfers.sent).toEqual([]);
  } finally {
    recovery.resolve();
  }
});

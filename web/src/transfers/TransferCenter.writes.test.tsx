import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { transfer } from "../test/handlers/transfers";
import { apiError, server } from "../test/server";
import type { Transfer } from "./api";
import { transferStore } from "./store";
import { TransferCenter } from "./TransferCenter";

// What the member sees after a write to a transfer the NAS lists. Canceling
// this window's own uploads is in TransferCenter.cancel.test.tsx.

const download = transfer({ id: "live", name: "资料.zip", state: "interrupted", finishedAt: undefined });
const canceled: Transfer = { ...download, state: "canceled", finishedAt: new Date().toISOString() };
const record = transfer({ id: "old", name: "旧记录.txt" });

const operations = [
  {
    operation: "canceling a download",
    route: "post /api/v1/transfers/live/cancel",
    label: "取消",
    row: download.name,
    done: () => HttpResponse.json(canceled),
  },
  {
    operation: "removing a record",
    route: "delete /api/v1/transfers/old",
    label: "从列表移除",
    row: record.name,
    history: true,
    done: () => new HttpResponse(null, { status: 204 }),
  },
  {
    operation: "clearing the history",
    route: "delete /api/v1/transfers",
    label: "清除记录",
    row: record.name,
    history: true,
    done: () => new HttpResponse(null, { status: 204 }),
  },
];

let listed: Transfer[];
let readable: boolean;
let reads: number;

beforeEach(() => {
  listed = [download, record];
  readable = true;
  reads = 0;
  // Only the reads a test asks for: no poll in between.
  vi.spyOn(transferStore, "watch").mockReturnValue(() => undefined);
  server.use(
    http.get("/api/v1/transfers", () => {
      reads++;
      return readable ? HttpResponse.json({ items: listed }) : HttpResponse.error();
    }),
  );
});
afterEach(() => {
  transferStore.reset();
  vi.restoreAllMocks();
});

describe.each(operations)("$operation", ({ route, label, row, history, done }) => {
  // press asks for the change; each answer is given once, in order.
  async function setup(...answers: Array<() => Response | Promise<Response>>) {
    const [method, path] = route.split(" ") as ["post" | "delete", string];
    const asked = vi.fn();
    server.use(
      http[method](path, () => {
        asked();
        return answers.shift()!();
      }),
    );
    transferStore.attach("user:alice");
    render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />);
    const user = userEvent.setup();
    await screen.findByText(download.name);
    if (history) await user.click(screen.getByRole("button", { name: /传输记录/ }));
    const press = () => user.click(screen.getByRole("button", { name: label }));
    return { user, asked, press, button: () => screen.getByRole("button", { name: label }) };
  }

  it("gives the reason of a refusal and reads the list again", async () => {
    const held = deferred();
    const { asked, press, button } = await setup(async () => {
      await held.promise;
      return HttpResponse.json(apiError("transfer_state"), { status: 409 });
    });
    await press();
    expect(button()).toBeDisabled();
    await press();
    held.resolve();
    expect(await screen.findByText("传输状态已变化")).toBeVisible();
    await waitFor(() => expect(button()).toBeEnabled());
    expect(screen.getByText(row)).toBeVisible();
    expect(asked).toHaveBeenCalledOnce();
    expect(reads).toBe(2);
  });

  it.each([
    ["a lost reply", () => HttpResponse.error()],
    ["a reply that is not the expected one", () => HttpResponse.json({ ...canceled, id: "other" }, { status: 200 })],
  ])("asks to look at the list after %s, and can be done again", async (_, lost) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { asked, press, button } = await setup(lost, () => {
      listed = history ? [download] : [canceled, record];
      return done();
    });
    await press();
    expect(await screen.findByText("没有收到 NAS 的答复，请核对列表")).toBeVisible();
    await waitFor(() => expect(button()).toBeEnabled());
    expect(screen.getByText(row)).toBeVisible();
    expect(asked).toHaveBeenCalledOnce();
    expect(reads).toBe(2);

    await press();
    await waitFor(() => expect(screen.queryByText(row)).not.toBeInTheDocument());
    expect(screen.queryByText(/没有收到 NAS 的答复/)).not.toBeInTheDocument();
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it("offers to read the list again when that failed too", async () => {
    const { user, asked, press } = await setup(() => {
      // It took effect; only its reply is lost.
      listed = history ? [download] : [canceled, record];
      readable = false;
      return HttpResponse.error();
    });
    await press();
    expect(await screen.findByText("没有收到 NAS 的答复，列表也没有更新")).toBeVisible();
    expect(screen.getByText(row)).toBeVisible();
    readable = true;
    await user.click(screen.getByRole("button", { name: "重新读取" }));
    await waitFor(() => expect(screen.queryByText(row)).not.toBeInTheDocument());
    expect(screen.getByText("没有收到 NAS 的答复，请核对列表")).toBeVisible();
    expect(screen.queryByText(/没有更新/)).not.toBeInTheDocument();
    expect(asked).toHaveBeenCalledOnce();
  });

  it("shows nothing to the account that signs in before the answer", async () => {
    const held = deferred();
    const { press } = await setup(async () => {
      await held.promise;
      return HttpResponse.error();
    });
    await press();
    act(() => transferStore.attach("user:bob"));
    held.resolve();
    await act(() => transferStore.refresh());
    expect(transferStore.getSnapshot()).toMatchObject({ busy: new Set(), clearing: false, notice: undefined });
  });
});

it.each([
  { label: "取消", gone: download, left: record, history: false },
  { label: "从列表移除", gone: record, left: download, history: true },
])("takes a transfer the NAS no longer has off the list ($label)", async ({ label, gone, left, history }) => {
  const missing = () => {
    listed = [left];
    return HttpResponse.json(apiError("not_found"), { status: 404 });
  };
  server.use(http.post("/api/v1/transfers/:id/cancel", missing), http.delete("/api/v1/transfers/:id", missing));
  transferStore.attach("user:alice");
  render(<TransferCenter onOpenFiles={() => undefined} onOpenLocation={() => undefined} />);
  const user = userEvent.setup();
  await screen.findByText(download.name);
  if (history) await user.click(screen.getByRole("button", { name: /传输记录/ }));
  await user.click(screen.getByRole("button", { name: label }));
  await waitFor(() => expect(screen.queryByText(gone.name)).not.toBeInTheDocument());
  expect(transferStore.getSnapshot().server.map((item) => item.id)).toEqual([left.id]);
  expect(transferStore.getSnapshot().notice).toBeUndefined();
});

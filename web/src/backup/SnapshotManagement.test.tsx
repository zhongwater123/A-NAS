import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { familyShot, manual, nightly, owner, personal, serve } from "../test/backupCenter";
import { deferred } from "../test/deferred";
import { apiError, http, server } from "../test/server";
import type { Snapshot } from "./api";
import { BackupCenter } from "./BackupCenter";

type Action = "keep" | "delete";
const kept: Snapshot = { ...nightly, origin: "manual" };
const lookAtTheList = "没有收到 NAS 的答复，请核对列表";
const refusal = (status: number, code: string) => () => HttpResponse.json(apiError(code), { status });

// start opens nightly in 快照 and answers its writes with answer. After the
// first one, lists are what each reading of the space's snapshots finds, the
// last of them from then on; undefined is a reading that fails.
async function start(answer: () => Response | Promise<Response>, lists: (Snapshot[] | undefined)[]) {
  serve({ snapshots: [nightly, familyShot] });
  const seen = { writes: 0, reads: 0 };
  const write = async () => {
    seen.writes++;
    return answer();
  };
  server.use(
    http.post("/api/v1/snapshots/{snapshotId}/keep", ({ response }) => write().then(response.untyped)),
    http.delete("/api/v1/snapshots/{snapshotId}", ({ response }) => write().then(response.untyped)),
    http.get("/api/v1/spaces/{spaceId}/snapshots", ({ params, response }) => {
      if (!seen.writes || params.spaceId !== personal.id) return;
      const items = lists[Math.min(seen.reads++, lists.length - 1)];
      return items
        ? response(200).json({ items })
        : response.untyped(HttpResponse.json(apiError("request_failed"), { status: 503 }));
    }),
  );
  const user = userEvent.setup();
  render(<BackupCenter userId={owner} isAdmin />);
  const go = (name: string) =>
    user.click(within(screen.getByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name }));
  await go("快照");
  await browser();
  const send = async (action: Action) => {
    await user.click((await browser()).getByRole("button", { name: action === "keep" ? "长期保留" : "删除" }));
    if (action === "delete")
      await user.click(
        within(screen.getByRole("dialog", { name: "删除这份快照？" })).getByRole("button", { name: "删除快照" }),
      );
  };
  return { user, go, send, seen };
}
const browser = async () => within(await screen.findByRole("region", { name: `快照 ${nightly.name}` }));

it("keeps a snapshot busy, on another page too, until the list was read again", async () => {
  const reply = deferred();
  const { go, send, seen } = await start(() => reply.promise.then(() => HttpResponse.json(kept)), [[kept, manual]]);
  await send("keep");
  await go("概览");
  await go("快照");
  expect((await browser()).getByRole("button", { name: "长期保留" })).toBeDisabled();
  await act(async () => reply.resolve());
  expect(await screen.findByText(/已保留这份快照/)).toBeVisible();
  const current = await browser();
  await waitFor(() => expect(current.queryByRole("button", { name: "长期保留" })).toBeNull());
  expect(current.getByRole("button", { name: "删除" })).toBeEnabled();
  expect(seen).toEqual({ writes: 1, reads: 1 });
});

it.each([
  { label: "an empty 204", answer: () => new Response(null, { status: 204 }) },
  { label: "a 404", answer: refusal(404, "not_found") },
])("takes $label for a deletion, in the overview as well", async ({ answer }) => {
  const { go, send, seen } = await start(answer, [[]]);
  await send("delete");
  expect(await screen.findByText(`已删除快照“${nightly.name}”`)).toBeVisible();
  await waitFor(() => expect(screen.queryByRole("region", { name: `快照 ${nightly.name}` })).toBeNull());
  expect(screen.queryByRole("dialog")).toBeNull();
  await go("概览");
  expect(await within(screen.getByRole("region", { name: "保护状态" })).findByText("共 1 份快照")).toBeVisible();
  expect(seen).toEqual({ writes: 1, reads: 1 });
});

it.each<{ action: Action; label: string; answer: () => Response; text: string }>([
  { action: "keep", label: "a 403", answer: refusal(403, "forbidden"), text: "没有权限执行这项操作" },
  {
    action: "delete",
    label: "a 423",
    answer: refusal(423, "volume_unavailable"),
    text: "数据卷当前不可用，请检查存储状态后重试",
  },
  { action: "delete", label: "a 500", answer: refusal(500, "internal_error"), text: lookAtTheList },
  { action: "delete", label: "a lost connection", answer: () => HttpResponse.error(), text: lookAtTheList },
  { action: "delete", label: "an unexpected 200", answer: () => HttpResponse.json({}), text: lookAtTheList },
  {
    action: "keep",
    label: "an incomplete 200",
    answer: () => HttpResponse.json({ id: kept.id, spaceId: kept.spaceId, origin: kept.origin }),
    text: lookAtTheList,
  },
])("reads the list once after $label to $action and leaves the next try to the member", async (failed) => {
  const { send, seen } = await start(failed.answer, [[nightly, manual]]);
  await send(failed.action);
  expect(await screen.findByRole("alert")).toHaveTextContent(failed.text);
  expect(screen.queryByText(/已删除快照|已保留这份快照/)).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(seen).toEqual({ writes: 1, reads: 1 });
  await send(failed.action);
  await waitFor(() => expect(seen.writes).toBe(2));
});

it("offers to read the list that did not come after a lost answer", async () => {
  const { user, send, seen } = await start(() => HttpResponse.error(), [undefined, [manual]]);
  await send("delete");
  expect(await screen.findByText("没有收到 NAS 的答复，列表也没有更新")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "重新读取" }));
  expect(await screen.findByRole("region", { name: `快照 ${manual.name}` })).toBeVisible();
  expect(seen).toEqual({ writes: 1, reads: 2 });
});

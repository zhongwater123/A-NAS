import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import { deferred } from "../test/deferred";
import { backupHandlers, schedule } from "../test/handlers/backup";
import { filesHandlers, ownSpace, sharedSpace } from "../test/handlers/files";
import { http, server } from "../test/server";
import { BackupCenter } from "./BackupCenter";

it("keeps a same-space whole-schedule save owned across normal Backup tab navigation while allowing an independent space", async () => {
  const schedules = [schedule(ownSpace, { enabled: true }), schedule(sharedSpace, { enabled: true })];
  const sent: { spaceId: string; time: string }[] = [];
  const applied: { spaceId: string; time: string }[] = [];
  const { promise: heldFirst, resolve: releaseFirst } = deferred();
  server.use(...filesHandlers({ spaces: [ownSpace, sharedSpace] }), ...backupHandlers({ schedules }));
  server.use(
    http.put("/api/v1/spaces/{spaceId}/snapshot-schedule", async ({ params, request, response }) => {
      const settings = await request.json();
      const spaceId = params.spaceId;
      sent.push({ spaceId, time: settings.time });
      if (spaceId === ownSpace.id && settings.time === "04:00") await heldFirst;
      const index = schedules.findIndex((item) => item.spaceId === spaceId);
      schedules[index] = { ...schedules[index], ...settings, tiers: settings.tiers ?? schedules[index].tiers };
      applied.push({ spaceId, time: settings.time });
      return response(200).json(schedules[index]);
    }),
  );
  const user = userEvent.setup();
  render(<BackupCenter userId="user:owner" isAdmin />);
  const nav = within(screen.getByRole("navigation", { name: "备份中心导航" }));
  const personal = () => within(screen.getByRole("region", { name: "个人空间的定时快照" }));
  const shared = () => within(screen.getByRole("region", { name: "共享空间的定时快照" }));
  try {
    await user.click(nav.getByRole("button", { name: "定时快照" }));
    await screen.findByRole("region", { name: "个人空间的定时快照" });
    expect(await personal().findByRole("combobox", { name: "小时" })).toHaveValue("03");
    fireEvent.change(personal().getByRole("combobox", { name: "小时" }), { target: { value: "04" } });
    await user.click(personal().getByRole("button", { name: "保存" }));
    await waitFor(() => expect(sent).toEqual([{ spaceId: ownSpace.id, time: "04:00" }]));
    expect(applied).toEqual([]);

    await user.click(nav.getByRole("button", { name: "概览" }));
    expect(screen.queryByRole("region", { name: "个人空间的定时快照" })).toBeNull();
    await user.click(nav.getByRole("button", { name: "定时快照" }));
    await screen.findByRole("region", { name: "个人空间的定时快照" });
    await screen.findByRole("region", { name: "共享空间的定时快照" });
    await personal().findByRole("combobox", { name: "小时" });

    // The other space can independently and normally save settings while
    // the first space's earlier whole-settings request remains unresolved.
    fireEvent.change(shared().getByRole("combobox", { name: "小时" }), { target: { value: "06" } });
    await user.click(shared().getByRole("button", { name: "保存" }));
    await waitFor(() => expect(applied).toEqual([{ spaceId: sharedSpace.id, time: "06:00" }]));

    const hour = personal().getByRole("combobox", { name: "小时" });
    if (!hour.hasAttribute("disabled")) fireEvent.change(hour, { target: { value: "05" } });
    const save = personal().queryByRole("button", { name: "保存" });
    if (save && !save.hasAttribute("disabled")) await user.click(save);
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 200)));
    // No second same-space write may be admitted while the first is still
    // pending; a different space is independent and remains usable.
    expect(sent).toEqual([
      { spaceId: ownSpace.id, time: "04:00" },
      { spaceId: sharedSpace.id, time: "06:00" },
    ]);
    await act(async () => releaseFirst());
    await waitFor(() => expect(personal().getByRole("combobox", { name: "小时" })).toHaveValue("04"));
    fireEvent.change(personal().getByRole("combobox", { name: "小时" }), { target: { value: "05" } });
    await user.click(personal().getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(applied).toEqual([
        { spaceId: sharedSpace.id, time: "06:00" },
        { spaceId: ownSpace.id, time: "04:00" },
        { spaceId: ownSpace.id, time: "05:00" },
      ]),
    );
    expect(sent).toHaveLength(3);
  } finally {
    await act(async () => releaseFirst());
  }
});

it("keeps a prior unknown schedule write blocked through tab retirement until an explicit successful same-space read", async () => {
  const { promise: held, resolve: release } = deferred();
  const schedules = [schedule(ownSpace, { enabled: true }), schedule(sharedSpace, { enabled: true })];
  const writes: string[] = [];
  const reads: string[] = [];
  let denied = false;
  server.use(...filesHandlers({ spaces: [ownSpace, sharedSpace] }), ...backupHandlers({ schedules }));
  server.use(
    http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ params, response }) => {
      reads.push(params.spaceId);
      if (denied && params.spaceId === ownSpace.id)
        return response(403).json({ error: { code: "forbidden", message: "not allowed" } });
      return response(200).json(schedules.find((item) => item.spaceId === params.spaceId)!);
    }),
    http.put("/api/v1/spaces/{spaceId}/snapshot-schedule", async ({ params, request, response }) => {
      const settings = await request.json();
      writes.push(`${params.spaceId}:${settings.time}`);
      await held;
      return response.untyped(Response.json({ error: { code: "request_failed" } }, { status: 503 }));
    }),
  );
  const user = userEvent.setup();
  render(<BackupCenter userId="user:owner" isAdmin />);
  const nav = within(screen.getByRole("navigation", { name: "备份中心导航" }));
  const card = () => within(screen.getByRole("region", { name: "个人空间的定时快照" }));
  try {
    await user.click(nav.getByRole("button", { name: "定时快照" }));
    await screen.findByRole("region", { name: "个人空间的定时快照" });
    expect(await card().findByRole("combobox", { name: "小时" })).toHaveValue("03");
    fireEvent.change(card().getByRole("combobox", { name: "小时" }), { target: { value: "04" } });
    await user.click(card().getByRole("button", { name: "保存" }));
    await waitFor(() => expect(writes).toEqual([`${ownSpace.id}:04:00`]));
    await user.click(nav.getByRole("button", { name: "概览" }));
    await act(async () => release());
    await user.click(nav.getByRole("button", { name: "定时快照" }));
    await screen.findByRole("region", { name: "个人空间的定时快照" });
    expect(await card().findByText(/无法确认此前保存结果/)).toBeVisible();
    expect(card().queryByText(/草稿仍在/)).toBeNull();
    expect(card().getByRole("combobox", { name: "小时" })).toHaveValue("03");
    const before = reads.length;
    fireEvent.change(card().getByRole("combobox", { name: "小时" }), { target: { value: "05" } });
    expect(card().getByRole("button", { name: "保存" })).toBeDisabled();
    expect(reads).toHaveLength(before);
    denied = true;
    await user.click(card().getByRole("button", { name: "读取设备设置" }));
    await waitFor(() => expect(card().getByRole("button", { name: "读取设备设置" })).toBeEnabled());
    expect(card().getByRole("button", { name: "保存" })).toBeDisabled();
    expect(reads.slice(before)).toEqual([ownSpace.id]);
    denied = false;
    await user.click(card().getByRole("button", { name: "读取设备设置" }));
    await waitFor(() => expect(card().getByRole("button", { name: "保存" })).toBeEnabled());
    expect(reads.slice(before)).toEqual([ownSpace.id, ownSpace.id]);
    expect(card().getByRole("combobox", { name: "小时" })).toHaveValue("05");
    expect(writes).toEqual([`${ownSpace.id}:04:00`]);
  } finally {
    release();
  }
});

it("describes an unconfirmed write accurately after the same card's draft is reset", async () => {
  const schedules = [schedule(ownSpace, { enabled: true })];
  const writes: string[] = [];
  let reads = 0;
  server.use(...filesHandlers({ spaces: [ownSpace] }), ...backupHandlers({ schedules }));
  server.use(
    http.get("/api/v1/spaces/{spaceId}/snapshot-schedule", ({ response }) => {
      reads++;
      return response(200).json(schedules[0]);
    }),
    http.put("/api/v1/spaces/{spaceId}/snapshot-schedule", async ({ request, response }) => {
      writes.push((await request.json()).time);
      return response.untyped(Response.json({ error: { code: "request_failed" } }, { status: 503 }));
    }),
  );
  const user = userEvent.setup();
  render(<BackupCenter userId="user:owner" isAdmin />);
  await user.click(
    within(screen.getByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "定时快照" }),
  );
  const card = within(await screen.findByRole("region", { name: "个人空间的定时快照" }));
  const hour = await card.findByRole("combobox", { name: "小时" });
  expect(hour).toHaveValue("03");
  fireEvent.change(hour, { target: { value: "04" } });
  await user.click(card.getByRole("button", { name: "保存" }));
  expect(await card.findByText(/无法确认保存结果，草稿仍在/)).toBeVisible();
  const before = reads;
  await user.click(card.getByRole("button", { name: "还原" }));
  expect(hour).toHaveValue("03");
  expect(card.getByText(/无法确认此前保存结果/)).toBeVisible();
  expect(card.queryByText(/草稿仍在/)).toBeNull();
  fireEvent.change(hour, { target: { value: "05" } });
  expect(card.getByRole("button", { name: "保存" })).toBeDisabled();
  expect(writes).toEqual(["04:00"]);
  expect(reads).toBe(before);
});

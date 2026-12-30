import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { Volume } from "../api.generated";
import {
  aMinuteLater,
  familyShot,
  hoursAgo,
  manual,
  nightly,
  openCenter,
  personal,
  serve,
  shared,
} from "../test/backupCenter";
import { deferred } from "../test/deferred";
import { schedule } from "../test/handlers/backup";
import { apiError, http, server } from "../test/server";
import type { Snapshot, SnapshotSchedule } from "./api";
import { diskCoverage } from "./OverviewPage";

const lists = "/api/v1/spaces/{spaceId}/snapshots";
const plans = "/api/v1/spaces/{spaceId}/snapshot-schedule";
const refuse = (status: number, code = "request_failed") => HttpResponse.json(apiError(code), { status });
const region = (name: string) => within(screen.getByRole("region", { name }));
const hero = () => region("保护状态");
const tomorrow = new Date(2026, 9, 13, 3).toISOString();
const scheduled = (own: Partial<SnapshotSchedule> = {}, other: Partial<SnapshotSchedule> = {}) => [
  schedule(personal, { enabled: true, nextRunAt: tomorrow, ...own }),
  schedule(shared, { enabled: true, nextRunAt: tomorrow, ...other }),
];

describe("the window", () => {
  it("offers a retry when the spaces cannot be read, and shows only one's own", async () => {
    let answer: () => Response | Promise<Response | undefined> | undefined = () => refuse(503);
    serve();
    server.use(
      http.get("/api/v1/spaces", async ({ response }) => {
        const given = await answer();
        return given && response.untyped(given);
      }),
    );
    const { user } = await openCenter();
    expect(await screen.findByRole("alert")).toHaveTextContent("请求失败，请稍后重试");
    const held = deferred();
    answer = () => held.promise.then(() => undefined);
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(screen.getByText("正在读取空间…")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    held.resolve();
    expect(await screen.findByRole("region", { name: "个人空间" })).toBeVisible();
    // Another member's space is viewed for its files, not managed here.
    const cards = screen.getAllByRole("button", { name: "浏览快照" }).map((button) => button.closest("section"));
    expect(cards.map((card) => card?.getAttribute("aria-label"))).toEqual(["个人空间", "共享空间"]);
  });

  it("reads again every minute, but not while it is minimized", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const snapshots = [manual];
    const folder = deferred();
    let reads = 0;
    serve({ snapshots });
    server.use(
      http.get(lists, ({ params }) => {
        if (params.spaceId === personal.id) reads++;
      }),
      http.get("/api/v1/snapshots/{snapshotId}/entries", async () => folder.promise),
    );
    const { frame } = await openCenter("快照");
    await screen.findByRole("region", { name: "快照 交付前" });
    snapshots.unshift(nightly);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(await screen.findByRole("option", { name: /定时快照/ })).toBeVisible();
    expect(reads).toBe(2);

    frame.hidden = true;
    snapshots.shift();
    await act(() => vi.advanceTimersByTimeAsync(180_000));
    expect(reads).toBe(2);
    frame.hidden = false;
    await waitFor(() => expect(screen.queryByRole("option", { name: /定时快照/ })).toBeNull());
    // A folder whose reading was under way is not left without one.
    folder.resolve();
    expect(await screen.findByText("这份快照里没有文件")).toBeVisible();
  });

  it("asks the NAS even when the browser says that it is offline", async () => {
    onlineManager.setOnline(false);
    onTestFinished(() => onlineManager.setOnline(true));
    serve();
    const { go } = await openCenter();
    expect(await screen.findByRole("heading", { name: "共享空间还没有开启定时快照" })).toBeVisible();
    await go("快照");
    expect(await screen.findByRole("button", { name: "恢复 文档" })).toBeEnabled();
    await go("找回文件");
    expect(await screen.findByText("快照里的文件都还在")).toBeVisible();
  });

  it("keeps the newest reading when an earlier one arrives late", async () => {
    serve();
    const { user, go } = await openCenter("快照");
    await screen.findByRole("option", { name: /交付前/ });
    const late = deferred();
    let reads = 0;
    server.use(
      http.get(lists, async ({ params, response }) => {
        if (params.spaceId !== personal.id) return;
        if (++reads > 1) return response(200).json({ items: [{ ...manual, name: "较新" }] });
        await late.promise;
        return response(200).json({ items: [{ ...manual, name: "较早" }, nightly] });
      }),
    );
    const refresh = screen.getByRole("button", { name: "刷新快照" });
    await user.click(refresh);
    await waitFor(() => expect(reads).toBe(1));
    await user.click(refresh);
    expect(await screen.findByRole("option", { name: /较新/ })).toBeVisible();
    await act(async () => {
      late.resolve();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByRole("option", { name: /较早/ })).toBeNull();
    await go("概览");
    expect(region("个人空间").getByText("共 1 份快照")).toBeVisible();
  });
});

describe("the overview", () => {
  it("sums up how each of the user's own spaces is protected", async () => {
    serve();
    const { user, nav, go } = await openCenter();
    expect(await screen.findByRole("heading", { name: "共享空间还没有开启定时快照" })).toBeVisible();
    expect(hero().getByText("部分开启")).toBeVisible();
    expect(hero().getByText("最近一次快照").closest("dl")).toHaveTextContent(
      "最近一次快照今天 09:00个人空间下次定时快照今天 13:00个人空间最早可回到10月10日 周六共 3 份快照",
    );
    const own = region("个人空间");
    expect(own.getByText("定时 · 每天 03:00")).toBeVisible();
    expect(own.getByText("最近一次").closest("dl")).toHaveTextContent(
      "最近一次3 小时前最早可回到昨天下次定时今天 13:00",
    );
    expect(own.getByRole("img", { name: "最近 14 天有 2 天拍了快照" })).toBeVisible();
    expect(own.getByText("共 2 份快照")).toBeVisible();
    expect(own.queryByRole("button", { name: "开启定时快照" })).toBeNull();
    expect(region("共享空间").getByText("未开启定时快照")).toBeVisible();
    expect(nav.getByText("1/2 个空间已开启定时快照")).toBeVisible();

    await user.click(hero().getByRole("button", { name: "开启定时快照" }));
    expect(screen.getByRole("heading", { name: "定时快照" })).toBeVisible();
    await go("概览");
    await user.click(region("共享空间").getByRole("button", { name: "浏览快照" }));
    expect(await screen.findByRole("region", { name: `快照 ${familyShot.name}` })).toBeVisible();
  });

  const waiting = "第一份快照拍好之前，误删、改坏的文件不能从快照找回。";
  it.each<{
    state: string;
    options: { snapshots?: Snapshot[]; schedules: SnapshotSchedule[] };
    isAdmin?: false;
    says: [label: string, headline: string, detail: string];
    sidebar: string;
    covered?: true;
    offers: string;
  }>([
    {
      state: "every space is protected",
      options: { schedules: scheduled() },
      says: [
        "防误删已开启",
        "误删、改坏的文件都能找回",
        "每个空间每天 03:00 自动拍一份快照，只保留最近的一部分，不用操心清理。",
      ],
      sidebar: "2/2 个空间已开启定时快照",
      covered: true,
      offers: "找回文件",
    },
    {
      state: "there are only manual snapshots",
      options: { schedules: [schedule(personal), schedule(shared)] },
      says: [
        "未开启",
        "还没有开启定时快照",
        "目前只有手动快照。开启定时快照后，每天自动留一份，误删的文件也能找回最近的版本。",
      ],
      sidebar: "尚未开启定时快照",
      covered: true,
      offers: "开启定时快照",
    },
    {
      state: "the last run failed",
      options: {
        schedules: scheduled({ lastRun: { at: hoursAgo(9), status: "failed", error: "volume_unavailable" } }),
      },
      says: [
        "需要处理",
        "最近一次定时快照没有成功",
        "个人空间的定时快照失败：数据卷当前不可用，请检查存储状态后重试。15 分钟后会自动重试。",
      ],
      sidebar: "最近一次定时快照失败",
      covered: true,
      offers: "找回文件",
    },
    {
      state: "no space has its first snapshot",
      options: { snapshots: [], schedules: scheduled() },
      says: ["还没有快照", "明天 03:00 拍第一份快照", waiting],
      sidebar: "2/2 个空间已开启定时快照",
      offers: "立即创建快照",
    },
    {
      // The server leaves the time out when it has none to give.
      state: "the shared space waits for its first snapshot, which a member cannot take",
      options: { snapshots: [nightly], schedules: scheduled({}, { nextRunAt: undefined, canManage: false }) },
      isAdmin: false,
      says: [
        "部分空间还没有快照",
        "共享空间等待第一份快照",
        "第一份快照拍好之前，那里误删、改坏的文件不能从快照找回。",
      ],
      sidebar: "2/2 个空间已开启定时快照",
      offers: "找回文件",
    },
    {
      state: "the shared space has no schedule, which a member cannot set",
      options: { schedules: scheduled({}, { enabled: false, canManage: false }) },
      isAdmin: false,
      says: ["部分开启", "共享空间还没有开启定时快照", "共享空间的定时快照由管理员设置，可以请管理员开启。"],
      sidebar: "1/2 个空间已开启定时快照",
      covered: true,
      offers: "找回文件",
    },
  ])("says what it means that $state", async ({ options, isAdmin, says, sidebar, covered, offers }) => {
    serve(options);
    const { nav } = await openCenter(undefined, { isAdmin: isAdmin ?? true });
    expect(await screen.findByRole("heading", { name: says[1] })).toBeVisible();
    for (const text of says) expect(hero().getByText(text)).toBeVisible();
    expect(nav.getByText(sidebar)).toBeVisible();
    expect(hero().getAllByRole("button")[0]).toHaveTextContent(offers);
    const coverage = region("能防范什么");
    if (covered) expect(coverage.getByText("已防护")).toBeVisible();
    else expect(coverage.queryByText("已防护")).toBeNull();
  });

  it("says nothing about protection until every space has answered", async () => {
    const held = deferred();
    serve({ schedules: scheduled() });
    server.use(http.get(plans, ({ params }) => (params.spaceId === shared.id ? held.promise : undefined)));
    const { nav } = await openCenter();
    await waitFor(() => expect(region("个人空间").getByText("共 2 份快照")).toBeVisible());
    expect(hero().getByText("正在检查…")).toBeVisible();
    expect(screen.getByRole("region", { name: "保护状态" })).toHaveAttribute("aria-busy", "true");
    expect(hero().queryByRole("heading")).toBeNull();
    expect(nav.getByText("正在检查保护状态…")).toBeVisible();
    held.resolve();
    expect(await hero().findByText("防误删已开启")).toBeVisible();
  });

  it("does not guess about a space it could not read, and reads only that one again", async () => {
    let failing = true;
    const asked: string[] = [];
    serve();
    const read = ({ spaceId }: { spaceId: string }) => {
      asked.push(spaceId);
      return failing && spaceId === shared.id ? refuse(503) : undefined;
    };
    server.use(
      http.untyped.get(`${window.location.origin}/api/v1/spaces/:spaceId/snapshots`, ({ params }) =>
        read({ spaceId: String(params.spaceId) }),
      ),
      http.untyped.get(`${window.location.origin}/api/v1/spaces/:spaceId/snapshot-schedule`, ({ params }) =>
        read({ spaceId: String(params.spaceId) }),
      ),
    );
    const { user, nav } = await openCenter();
    expect(await screen.findByRole("heading", { name: "无法确认保护状态" })).toBeVisible();
    expect(hero().getByText("未确认")).toBeVisible();
    expect(nav.getByText("保护状态未确认")).toBeVisible();
    expect(region("能防范什么").queryByText("已防护")).toBeNull();
    expect(region("个人空间").getByText("共 2 份快照")).toBeVisible();
    const card = region("共享空间");
    expect(card.getByText("无法读取定时快照设置。请求失败，请稍后重试")).toBeVisible();
    expect(card.getByText("无法读取快照。请求失败，请稍后重试")).toBeVisible();
    expect(card.queryByText("未开启定时快照")).toBeNull();
    failing = false;
    asked.length = 0;
    await user.click(card.getByRole("button", { name: "重试读取共享空间的保护状态" }));
    expect(await screen.findByRole("heading", { name: "共享空间还没有开启定时快照" })).toBeVisible();
    expect(card.getByText("共 1 份快照")).toBeVisible();
    expect(asked).toEqual([shared.id, shared.id]);
  });

  it("says that the data volume is offline and keeps what is known of the other space", async () => {
    serve();
    server.use(
      http.get(lists, ({ params, response }) =>
        params.spaceId === shared.id ? response.untyped(refuse(423, "volume_unavailable")) : undefined,
      ),
    );
    const { nav } = await openCenter();
    expect(await screen.findByRole("heading", { name: "数据卷当前不可用" })).toBeVisible();
    expect(nav.getByText("数据卷离线")).toBeVisible();
    expect(region("共享空间").getByText("数据卷离线")).toBeVisible();
    expect(region("共享空间").getByRole("button", { name: "立即创建快照" })).toBeDisabled();
    expect(region("个人空间").getByText("定时 · 每天 03:00")).toBeVisible();
  });

  it("does not count a schedule read before as protection once reading it fails", async () => {
    let failing = false;
    serve({ schedules: scheduled() });
    server.use(
      http.get(plans, ({ params, response }) =>
        failing && params.spaceId === shared.id ? response.untyped(refuse(503)) : undefined,
      ),
    );
    const { user, nav, go } = await openCenter();
    await screen.findByRole("heading", { name: "误删、改坏的文件都能找回" });
    await user.click(nav.getByRole("button", { name: /^外部备份/ }));
    const advice = within(await screen.findByRole("region", { name: "在此之前" }));
    expect(advice.getByText(/每个空间都已开启定时快照，误删的文件可以找回。$/)).toBeVisible();
    failing = true;
    await aMinuteLater();
    expect(await advice.findByText(/^部分空间的快照保护状态暂未确认。/)).toBeVisible();
    expect(advice.queryByRole("button")).toBeNull();
    await go("概览");
    expect(screen.getByRole("heading", { name: "无法确认保护状态" })).toBeVisible();
    expect(region("共享空间").getByText("定时设置未确认")).toBeVisible();
    expect(region("能防范什么").queryByText("已防护")).toBeNull();
    expect(nav.getByText("保护状态未确认")).toBeVisible();
  });

  it("advises to copy what matters and to schedule every space until there are backups", async () => {
    serve();
    const { user } = await openCenter();
    await user.click(await screen.findByRole("button", { name: "了解" }));
    const advice = region("在此之前");
    expect(await advice.findByText(/，并为每个空间开启定时快照。$/)).toBeVisible();
    await user.click(advice.getByRole("button", { name: "开启定时快照" }));
    expect(screen.getByRole("heading", { name: "定时快照" })).toBeVisible();
  });
});

describe("what a failed disk takes", () => {
  const mirror: Volume = { id: "volume:data", diskIds: ["disk:a", "disk:b"], layout: "mirror", state: "available" };

  it("is said beside the status as the volume changes, with the way to replace a disk", async () => {
    let failing = false;
    const volumes = [mirror];
    serve({ volumes });
    server.use(http.get("/api/v1/volumes", ({ response }) => (failing ? response.untyped(refuse(503)) : undefined)));
    const onOpenStorage = vi.fn();
    const { user } = await openCenter(undefined, { onOpenStorage });
    const disk = await screen.findByRole("note", { name: "快照不是备份" });
    await waitFor(() => expect(disk).toHaveTextContent("一块硬盘损坏已防护"));
    expect(within(disk).queryByRole("button", { name: "更换硬盘" })).toBeNull();

    volumes[0] = { ...mirror, state: "degraded", missingDisks: [{ id: "disk:b" }] };
    await aMinuteLater();
    await waitFor(() => expect(disk).toHaveTextContent("硬盘损坏缺少一块硬盘"));
    await user.click(within(disk).getByRole("button", { name: "更换硬盘" }));
    expect(onOpenStorage).toHaveBeenCalledOnce();

    // What was read before no longer says how the volume is.
    failing = true;
    await aMinuteLater();
    await waitFor(() =>
      expect(disk).toHaveTextContent("硬盘损坏快照和文件保存在同一个数据卷上，数据卷损坏时会一起丢失。"),
    );
  });

  const lone = { layout: "single" as const, diskIds: ["disk:a"] };
  const three = { diskIds: ["disk:a", "disk:b", "disk:c"] };
  const [b] = [{ id: "disk:b" }];
  const running = { state: "running" as const, convertedBytes: 1, totalBytes: 2 };
  it.each<[Partial<Volume>, string, string]>([
    [{}, "已防护", "数据卷为镜像（RAID 1），坏一块硬盘，文件不丢，换盘后恢复。两块硬盘都坏时，快照会和文件一起丢失。"],
    [three, "已防护", "数据卷为镜像，坏一块硬盘，文件不丢。多块硬盘损坏时，文件和快照都可能丢失。"],
    [{ state: "degraded" }, "缺少一块硬盘", "镜像缺少一块硬盘，部分文件可能只剩一份，再坏一块硬盘可能丢失文件。"],
    [
      { state: "unavailable", missingDisks: [b, { id: "disk:a" }] },
      "缺少 2 块硬盘",
      "镜像缺少 2 块硬盘，无法确认文件是否还有两份。请接回硬盘并检查数据卷状态。",
    ],
    [
      { state: "read_only", missingDisks: [b] },
      "缺少一块硬盘",
      "镜像缺少一块硬盘，无法确认文件是否还有两份。请接回硬盘并检查数据卷状态。",
    ],
    [{ restoring: true }, "正在恢复冗余", "缺盘期间写入的文件正在复制到另一块硬盘，完成前它们只有一份。"],
    [{ conversion: running }, "正在转为镜像", "转换完成前，部分文件只有一份。"],
    [{ state: "read_only" }, "无法确认", "数据卷变为只读，恢复正常后才能确认每个文件是否有两份。"],
    [{ state: "unavailable" }, "无法确认", "数据卷不可用，恢复正常后才能确认每个文件是否有两份。"],
    [lone, "尚未防护", "数据卷为单盘，硬盘损坏会丢失全部文件，快照也一起丢失。"],
    [{ layout: "span" }, "尚未防护", "数据卷为扩容（不冗余），坏一块硬盘，那块盘上的文件会丢失，快照也一起丢失。"],
    [{ layout: "stripe" }, "尚未防护", "数据卷为条带（RAID 0），坏一块硬盘，几乎所有文件都会丢失，快照也一起丢失。"],
  ])("follows the volume's layout and state: %j", (change, badge, text) => {
    const { replace = false, ...said } = diskCoverage({ ...mirror, ...change });
    expect(said).toEqual({ safe: badge === "已防护", badge, text });
    expect(replace).toBe(change.state === "degraded");
  });
});

describe("creating a snapshot", () => {
  const unanswered = "没有收到 NAS 的答复，请核对列表";
  const noon = "手动快照 2026-10-12 12:00";
  const created = (name: string, more: object = {}) => ({ ...manual, id: "snapshot:new", name, ...more });

  // open shows the overview over snapshots and answers each creation, by name
  // and number, with answer. create opens the personal space's dialog.
  async function open(
    answer: (name: string, nth: number) => Response,
    options: Parameters<typeof serve>[0] = { snapshots: [familyShot] },
  ) {
    serve(options);
    const sent: { spaceId: string; name: string }[] = [];
    server.use(
      http.post(lists, async ({ params, request, response }) => {
        const { name } = await request.json();
        sent.push({ spaceId: params.spaceId, name });
        return response.untyped(answer(name, sent.length));
      }),
    );
    const center = await openCenter();
    await screen.findByRole("region", { name: "个人空间" });
    const create = async (card = "个人空间") => {
      await center.user.click(region(card).getByRole("button", { name: "立即创建快照" }));
      const dialog = within(screen.getByRole("dialog", { name: "创建快照" }));
      const field = dialog.getByRole("textbox", { name: "快照名称" });
      const rename = (name: string) => fireEvent.change(field, { target: { value: name } });
      const submit = () => center.user.click(dialog.getByRole("button", { name: "创建快照" }));
      return { dialog, field, rename, submit };
    };
    return { ...center, sent, create };
  }

  it("names it after the minute it is taken and shows it, or keeps the name given", async () => {
    const snapshots: Snapshot[] = [];
    const answer = (name: string, nth: number) => {
      const taken = created(name, { id: `snapshot:${nth}`, createdAt: hoursAgo(0) });
      snapshots.unshift(taken);
      return HttpResponse.json(taken, { status: 201 });
    };
    const { user, go, sent, create } = await open(answer, { snapshots, schedules: scheduled() });
    // The first snapshot is offered at the top, for the space that lacks one.
    await screen.findByRole("heading", { name: "明天 03:00 拍第一份快照" });
    const first = await create("保护状态");
    expect(first.dialog.getByText("个人空间")).toBeVisible();
    expect(first.field).toHaveValue(noon);
    vi.setSystemTime(new Date(2026, 9, 12, 12, 1, 30));
    await first.submit();
    expect(await screen.findByText("已创建快照“手动快照 2026-10-12 12:01”")).toBeVisible();
    expect(await screen.findByRole("heading", { name: "共享空间明天 03:00 拍第一份快照" })).toBeVisible();
    snapshots.unshift({ ...manual, id: "snapshot:newer", name: "更新的" });
    await user.click(screen.getByRole("button", { name: "查看" }));
    expect(await screen.findByRole("region", { name: "快照 手动快照 2026-10-12 12:01" })).toBeVisible();

    await go("概览");
    const second = await create();
    second.rename(" 整理照片前 ");
    await second.submit();
    await waitFor(() =>
      expect(sent).toEqual([
        { spaceId: personal.id, name: "手动快照 2026-10-12 12:01" },
        { spaceId: personal.id, name: "整理照片前" },
      ]),
    );
  });

  it("asks for the same one again after no answer, so that no second one is made", async () => {
    const snapshots = [familyShot];
    // The NAS made it the first time, and the list shows it from then on.
    const answer = (name: string, nth: number) => {
      snapshots[1] = created(name);
      return nth < 3 ? HttpResponse.error() : refuse(409, "name_conflict");
    };
    const { sent, create } = await open(answer, { snapshots });
    const { dialog, submit } = await create();
    await submit();
    expect(await dialog.findByText(unanswered)).toBeVisible();
    vi.setSystemTime(new Date(2026, 9, 12, 12, 2));
    await submit();
    expect(await dialog.findByText(unanswered)).toBeVisible();
    await submit();
    expect(await screen.findByText(`快照“${noon}”已在列表中，没有重复创建`)).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent).toEqual(Array(3).fill({ spaceId: personal.id, name: noon }));
    expect((await create()).field).toHaveValue("手动快照 2026-10-12 12:02");
  });

  it("does not take an older one of the same name for the one that got no answer", async () => {
    const { create } = await open((_, nth) => (nth === 1 ? HttpResponse.error() : refuse(409, "name_conflict")), {
      snapshots: [manual],
    });
    const { dialog, rename, submit } = await create();
    rename(manual.name);
    await submit();
    expect(await dialog.findByText(unanswered)).toBeVisible();
    await submit();
    expect(await dialog.findByText("这个空间已有同名快照")).toBeVisible();
  });

  it("remembers its name until the list was read, which the dialog offers", async () => {
    let failing = false;
    const { user, create } = await open(() => {
      failing = true;
      return HttpResponse.error();
    });
    server.use(http.get(lists, () => (failing ? HttpResponse.error() : undefined)));
    const first = await create();
    await first.submit();
    expect(await first.dialog.findByText("没有收到 NAS 的答复，列表也没有更新")).toBeVisible();
    await user.click(first.dialog.getByRole("button", { name: "取消" }));
    vi.setSystemTime(new Date(2026, 9, 12, 12, 2));
    const again = await create();
    expect(again.field).toHaveValue(noon);
    await again.submit();
    const reread = await again.dialog.findByRole("button", { name: "重新读取" });
    failing = false;
    await user.click(reread);
    expect(await again.dialog.findByText(unanswered)).toBeVisible();
    // The member has now seen the list: the next one is another snapshot.
    await user.click(again.dialog.getByRole("button", { name: "取消" }));
    expect((await create()).field).toHaveValue("手动快照 2026-10-12 12:02");
  });

  it.each([
    ["another space's snapshot", { spaceId: shared.id }],
    ["another name", { name: "另一份" }],
    ["a scheduled one", { origin: "scheduled" }],
    ["no id", { id: "" }],
    ["a broken size", { sizeBytes: "broken" }],
  ])("does not claim that it was made on an answer with %s", async (_, change) => {
    const { create } = await open((name) => HttpResponse.json(created(name, change), { status: 201 }));
    const { dialog, submit } = await create();
    await submit();
    expect(await dialog.findByText(unanswered)).toBeVisible();
    expect(screen.queryByText(/已创建快照/)).toBeNull();
  });

  it("lets a name that is taken be corrected", async () => {
    const { sent, create } = await open((name, nth) =>
      nth === 1 ? refuse(409, "name_conflict") : HttpResponse.json(created(name), { status: 201 }),
    );
    const { dialog, rename, submit } = await create();
    await submit();
    expect(await dialog.findByText("这个空间已有同名快照")).toBeVisible();
    rename("另一个有效名称");
    await submit();
    expect(await screen.findByText("已创建快照“另一个有效名称”")).toBeVisible();
    expect(sent.map(({ name }) => name)).toEqual([noon, "另一个有效名称"]);
  });
});

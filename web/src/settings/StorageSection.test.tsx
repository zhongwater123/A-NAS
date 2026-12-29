import { act, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { Disk, PlannedDisk, StoragePlan, Volume } from "../api.generated";
import { resetSystemUpdate } from "../systemupdate/status";
import { deferred } from "../test/deferred";
import { healthyState, session } from "../test/fixtures";
import { disk, storagePlan, volume } from "../test/handlers/storage";
import { alice } from "../test/handlers/users";
import { apiError, http, pathOf, server } from "../test/server";
import { openSection, openSettings, press, serveSettings } from "../test/settingsWindow";
import { useStoragePlan } from "./storagePlan";
import { useStoragePlanSlot } from "./storagePlanSlot";

const GiB = 1024 ** 3;
const half = { model: "ST500DM002-1BD142", capacityBytes: 500_107_862_016 };

// hostWith is the host with these disks; inVolume is one the data volume uses.
const hostWith = (...disks: Disk[]) => ({ ...healthyState, disks });
const inVolume = (id: string) =>
  disk(id, {
    ...half,
    role: "data",
    inUse: true,
    filesystems: ["btrfs"],
    eligibleForDataVolume: false,
    ineligibleReasons: ["data_volume", "in_use"],
  });
const planned = (id: string, fields: Partial<PlannedDisk> = {}): PlannedDisk => ({
  ...half,
  id,
  fingerprint: `${id}-fingerprint`,
  signatures: [],
  ...fields,
});

const page = () => within(document.querySelector<HTMLElement>("[data-settings-main]")!);
const wizard = (name = "初始化数据卷") => within(screen.getByRole("region", { name }));
const volumeMeter = () => screen.getByRole("meter", { name: "数据卷已用空间" });
const heading = (name: string) => screen.findByRole("heading", { name });
const refresh = () => press("刷新存储状态");
// What the page offers to do, beside reading its state again.
const offers = () =>
  page()
    .getAllByRole<HTMLButtonElement>("button")
    .filter((button) => !button.disabled && button.textContent)
    .map((button) => button.textContent);
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

// run confirms the plan on screen with its phrase, reads the last warning and runs it.
async function run(phrase: string, warning: string, label: string) {
  await userEvent.type(await screen.findByLabelText(/输入确认短语/), phrase);
  await press("确认计划");
  expect(await screen.findByText(warning)).toBeVisible();
  await press(label);
}

beforeEach(() => setSession(session()));
afterEach(() => {
  setSession();
  resetSystemUpdate();
});

describe("the disks and the data volume", () => {
  it("are shown to members, who can change nothing", async () => {
    const asked: string[] = [];
    serveSettings({ volumes: [volume({ spread: { state: "waiting", unusableBytes: 1 } })] });
    server.use(
      http.get("/api/v1/storage/plans", ({ request, response }) => {
        asked.push(pathOf(request));
        return response(200).json({ items: [] });
      }),
    );
    openSettings("storage", session(alice));
    expect(await screen.findByText("分散文件已暂停")).toBeVisible();
    expect(screen.getByText("A-NAS Fake HDD")).toBeVisible();
    expect(offers()).toEqual([]);
    server.use(http.get("/api/v1/volumes", ({ response }) => response(200).json({ items: [] })));
    await refresh();
    expect(await screen.findByText(/请联系管理员初始化/)).toBeVisible();
    expect(offers()).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("lists disks that cannot be used with the reason, and does not offer them", async () => {
    const unusable = (id: string, ineligibleReasons: Disk["ineligibleReasons"], fields: Partial<Disk> = {}) =>
      disk(id, { eligibleForDataVolume: false, ineligibleReasons, ...fields });
    serveSettings({
      hostState: hostWith(
        disk("disk:good"),
        unusable("observation:empty", ["missing_model", "missing_capacity"], { model: "", capacityBytes: 0 }),
        unusable("observation:twin", ["duplicate_identity"]),
        unusable("disk:usb", ["unsupported_transport", "removable"], { transport: "usb", removable: true }),
      ),
    });
    openSettings("storage");
    expect(await screen.findByText("未识别设备")).toBeVisible();
    expect(screen.getByText("容量未知")).toBeVisible();
    expect(screen.getByText("设备未提供型号；未检测到存储介质或容量未知")).toBeVisible();
    expect(screen.getByText("硬盘身份与其他设备重复，不能安全选择")).toBeVisible();
    expect(screen.getByText("USB 等外接硬盘不能加入数据卷；可移除设备不能加入数据卷")).toBeVisible();
    await press("初始化数据卷…");
    const boxes = wizard().getAllByRole<HTMLInputElement>("checkbox");
    expect(boxes.filter((box) => !box.disabled).map((box) => box.value)).toEqual(["disk:good"]);
    expect(boxes).toHaveLength(4);
  });

  it("says when the device reports no disk", async () => {
    serveSettings({ hostState: hostWith() });
    openSettings("storage");
    expect(await screen.findByText("未检测到磁盘")).toBeVisible();
  });

  const mirror = { layout: "mirror" as const, diskIds: ["disk:a", "disk:b"] };
  const missing = [{ id: "disk:gone", ...half }];

  it.each<{ is: string; says: string[]; bars?: object; offered?: string[]; fields: Partial<Volume> }>([
    {
      is: "online",
      fields: { capacityBytes: 480 * GiB, availableBytes: 280 * GiB },
      says: ["在线", "Btrfs · 单盘 · 1 块硬盘", "已用，共 480 GiB", "可用 280 GiB"],
      bars: { 数据卷已用空间: "42" },
      offered: ["设置用途…"],
    },
    {
      is: "of unknown usage, which is not full",
      fields: { capacityBytes: 500_107_862_016 },
      says: ["已用空间未知 · 共 466 GiB"],
      offered: ["设置用途…"],
    },
    { is: "read-only", fields: { state: "read_only" }, says: ["只读", "数据卷在线且可写时才能加入新硬盘。"] },
    {
      is: "converting, but stopped",
      fields: { ...mirror, conversion: { state: "waiting", convertedBytes: 80 * GiB, totalBytes: 200 * GiB } },
      says: ["转换中", "转换为镜像已暂停", "Btrfs · 镜像（RAID 1） · 2 块硬盘", "数据卷转换完成后才能加入新硬盘。"],
      bars: { 转换为镜像: "40" },
      offered: ["继续转换"],
    },
    {
      is: "short of space until its files are spread",
      fields: { ...mirror, spread: { state: "waiting", unusableBytes: 230 * GiB } },
      says: ["分散文件已暂停", "还有 230 GiB 空间要等文件分散完才能使用"],
      offered: ["继续分散", "设置用途…"],
    },
    {
      is: "short of space after spreading",
      fields: { ...mirror, spread: { state: "stopped", unusableBytes: 120 * GiB } },
      says: ["分散后仍有空间用不上", "还有 120 GiB 空间用不上"],
      offered: ["继续分散", "设置用途…"],
    },
    {
      is: "still spreading after its space became usable",
      fields: { ...mirror, spread: { state: "running", unusableBytes: 0 } },
      says: ["正在把文件分散到全部硬盘", "文件分散完后才能加入新硬盘。"],
    },
    {
      is: "restoring its redundancy",
      fields: { ...mirror, restoring: true },
      says: ["恢复中", "正在恢复冗余"],
      bars: { 恢复冗余: null },
      offered: ["设置用途…"],
    },
    {
      is: "restoring its redundancy, with progress",
      fields: {
        ...mirror,
        restoring: true,
        conversion: { state: "running", convertedBytes: 82 * GiB, totalBytes: 200 * GiB },
      },
      says: ["恢复中", "正在恢复冗余"],
      bars: { 恢复冗余: "41" },
    },
    {
      is: "offline without one of its disks",
      fields: { layout: "span", diskIds: ["disk:a", "disk:gone"], state: "unavailable", missingDisks: missing },
      says: [
        "离线",
        "Btrfs · 扩容（不冗余） · 2 块硬盘",
        "缺少 1 块硬盘",
        "接回缺少的硬盘并重启设备后，数据卷恢复在线。",
        "数据盘",
        "未使用",
        "发现 1 块未使用的硬盘",
      ],
    },
  ])("say when the volume is $is", async ({ fields, says, bars = {}, offered = [] }) => {
    const shown = volume({ diskIds: ["disk:a"], ...fields });
    // The host shows the disks of a volume that is not mounted as unused.
    const own = shown
      .diskIds!.filter((id) => id !== "disk:gone")
      .map((id) => (shown.state === "unavailable" ? disk(id) : inVolume(id)));
    serveSettings({ hostState: hostWith(...own, disk("disk:spare")), volumes: [shown] });
    openSettings("storage");
    for (const text of says) expect(await screen.findByText(text)).toBeVisible();
    const drawn = [...page().queryAllByRole("meter"), ...page().queryAllByRole("progressbar")];
    expect(
      Object.fromEntries(drawn.map((bar) => [bar.getAttribute("aria-label"), bar.getAttribute("aria-valuenow")])),
    ).toEqual(bars);
    expect(offers()).toEqual(offered);
  });

  it.each([
    ["继续转换", { conversion: { state: "waiting", convertedBytes: 80, totalBytes: 200 } }],
    ["继续分散", { spread: { state: "waiting", unusableBytes: 120 } }],
  ] as const)("go on with a stopped change: %s", async (label, fields) => {
    const volumes = [volume({ ...mirror, ...fields })];
    const sent = serveSettings({ volumes });
    openSettings("storage");
    await screen.findByRole("button", { name: label });
    volumes[0] = volume(mirror);
    await press(label);
    await waitFor(() => expect(screen.queryByRole("button", { name: label })).toBeNull());
    expect(sent.requests).toEqual(["POST /api/v1/volumes/volume%3Adata/conversion"]);
  });
});

describe("a plan for the disks", () => {
  it("creates a data volume across two disks once it is confirmed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const diskIds = ["disk:one", "disk:two"];
    const plan = storagePlan("plan:span", {
      layout: "span",
      disks: [...diskIds.map((id) => planned(id)), planned("disk:unnamed", { model: "" })],
      confirmationPhrase: "ERASE one two",
    });
    const volumes: Volume[] = [];
    const sent = serveSettings({
      hostState: hostWith(...diskIds.map((id) => disk(id, half))),
      volumes,
      plan,
      operation: { ...plan, state: "succeeded" },
    });
    const run: unknown[] = [];
    server.use(
      http.post("/api/v1/storage/plans/{planId}/confirm", async ({ request, response }) => {
        run.push(pathOf(request), await request.json());
        return response(200).json({ ...plan, state: "confirmed" });
      }),
      http.post("/api/v1/storage/plans/{planId}/execute", ({ request, response }) => {
        run.push(pathOf(request));
        volumes.push(volume({ diskIds, layout: "span" }));
        return response(202).json({ ...plan, state: "running", step: "format" });
      }),
    );
    openSettings("storage");
    await press("初始化数据卷…");
    for (const box of wizard().getAllByRole("checkbox")) await userEvent.click(box);
    await press("下一步");
    expect(wizard().getByRole("radio", { name: /镜像.*466 GiB/ })).toBeChecked();
    await userEvent.click(wizard().getByText("扩容"));
    expect(wizard().getByRole("radio", { name: /扩容.*932 GiB/ })).toBeChecked();
    await press("生成格式化计划");
    expect(await heading("破坏性操作计划")).toBeVisible();
    expect(sent.plans).toEqual([{ diskIds, layout: "span" }]);

    await userEvent.type(screen.getByLabelText(/输入确认短语/), "ERASE one two");
    await press("确认计划");
    expect(
      await screen.findByText(
        "2 块 ST500DM002-1BD142、未识别设备 上的全部分区和数据将被永久清除，然后创建新的数据卷。",
      ),
    ).toBeVisible();
    const confirmed = ["/api/v1/storage/plans/plan%3Aspan/confirm", { confirmationPhrase: "ERASE one two" }];
    expect(run).toEqual(confirmed);
    await press("清除硬盘并创建数据卷");
    expect(await screen.findByText("正在格式化，固态硬盘可能要几分钟…")).toBeVisible();
    await advance(1500);
    expect(await screen.findByText("数据卷已创建")).toBeVisible();
    expect(run).toEqual([...confirmed, "/api/v1/storage/plans/plan%3Aspan/execute"]);
    await press("完成");
    expect(await screen.findByText("Btrfs · 扩容（不冗余） · 2 块硬盘")).toBeVisible();
  });

  it("stays across sections and when Settings closes, until it is cancelled", async () => {
    const sent = serveSettings({ plan: storagePlan("plan:pending") });
    const settings = openSettings("storage");
    await press("初始化数据卷…");
    await press("生成格式化计划");
    await userEvent.type(await screen.findByLabelText(/输入确认短语/), "ERASE");
    await openSection("概览");
    expect(screen.queryByRole("heading", { name: "破坏性操作计划" })).toBeNull();
    settings.show({ open: false });
    settings.show({ open: true });
    await openSection("存储");
    expect(screen.getByLabelText(/输入确认短语/)).toHaveValue("ERASE");
    expect(screen.getByRole("button", { name: "确认计划" })).toBeDisabled();
    await press("取消计划并关闭");
    expect(await heading("尚未创建数据卷")).toBeVisible();
    await press("初始化数据卷…");
    await press("生成格式化计划");
    await press("取消计划");
    expect(await heading("尚未创建数据卷")).toBeVisible();
    const cancel = "POST /api/v1/storage/plans/plan%3Apending/cancel";
    expect(sent.requests).toEqual([cancel, cancel]);
    expect(offers()).toEqual(["初始化数据卷…"]);
  });

  it("counts down to its end, and cannot be confirmed after it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-10-23T10:00:00Z"));
    serveSettings({ plan: storagePlan("plan:short", { expiresAt: "2026-10-23T10:02:30Z" }) });
    openSettings("storage");
    await press("初始化数据卷…");
    await press("生成格式化计划");
    expect(await screen.findByText(/还剩约 3 分钟/)).toBeVisible();
    await advance(31_000);
    expect(screen.getByText(/还剩约 2 分钟/)).toBeVisible();
    await advance(120_000);
    expect(screen.getByText("计划已过期")).toBeVisible();
    expect(screen.queryByRole("button", { name: "确认计划" })).toBeNull();
    await press("重新开始");
    expect(await screen.findByRole("button", { name: "生成格式化计划" })).toBeEnabled();
  });

  it("adds a new disk to the data volume as a mirror", async () => {
    const plan = storagePlan("plan:add", {
      kind: "add_disks",
      layout: "mirror",
      disks: [planned("disk:spare", { signatures: [{ type: "linux_raid_member", label: "OrangePi3B:0" }] })],
      confirmationPhrase: "ERASE k:spare",
      actions: [{ kind: "convert_layout", description: "在后台把数据卷从单盘转换为镜像（RAID 1）" }],
    });
    const sent = serveSettings({
      hostState: hostWith(inVolume("disk:data"), disk("disk:spare", { ...half, filesystems: ["linux_raid_member"] })),
      volumes: [volume({ capacityBytes: 480 * GiB, availableBytes: 280 * GiB })],
      plan,
    });
    openSettings("storage");
    expect(await screen.findByText("发现 1 块未使用的硬盘")).toBeVisible();
    expect(screen.getByText("有旧数据")).toBeVisible();
    await press("设置用途…");
    const adding = wizard("设置硬盘用途");
    expect(adding.getByRole("radio", { name: /用作备份盘/ })).toBeDisabled();
    expect(adding.getByRole("checkbox", { name: /ST500DM002/ })).toBeChecked();
    await press("下一步");
    expect(adding.getByRole("radio", { name: /镜像/ })).toBeChecked();
    expect(adding.getByText("推荐")).toBeVisible();
    await press("生成计划");
    expect(await adding.findByText("将清除：linux_raid_member（OrangePi3B:0）")).toBeVisible();
    expect(adding.getByText("硬盘上有其他系统留下的数据")).toBeVisible();
    expect(adding.getByText("在后台把数据卷从单盘转换为镜像（RAID 1）")).toBeVisible();
    expect(sent.plans).toEqual([{ diskIds: ["disk:spare"], layout: "mirror" }]);
    await run(
      "ERASE k:spare",
      "ST500DM002-1BD142 上的全部分区和数据将被永久清除，然后加入数据卷。数据卷上已有的文件不受影响。",
      "清除硬盘并加入数据卷",
    );
    expect(await adding.findByText("硬盘已加入数据卷")).toBeVisible();
    await press("完成");
    expect(screen.queryByRole("region", { name: "设置硬盘用途" })).toBeNull();
  });

  it("adds a disk to a mirror without changing its layout", async () => {
    const sent = serveSettings({
      hostState: hostWith(inVolume("disk:data"), inVolume("disk:data-2"), disk("disk:spare", half)),
      volumes: [volume({ diskIds: ["disk:data", "disk:data-2"], layout: "mirror" })],
    });
    openSettings("storage");
    expect(await screen.findByText("可以加入数据卷，增加容量；数据卷仍为镜像（RAID 1）。")).toBeVisible();
    await press("设置用途…");
    expect(screen.getByText("可用容量 466 GiB → 699 GiB")).toBeVisible();
    await press("生成计划");
    await waitFor(() => expect(sent.plans).toEqual([{ diskIds: ["disk:spare"] }]));
  });

  // degraded is a mirror without one of its disks, beside a disk large enough
  // to replace it and one that is too small.
  const degraded = {
    hostState: hostWith(
      inVolume("disk:data"),
      disk("disk:large", { model: "WDC WD10EZEX", capacityBytes: 1_000_204_886_016 }),
      disk("disk:small", { model: "Small SSD", capacityBytes: 256_060_514_304, rotational: false }),
    ),
    volumes: [
      volume({
        diskIds: ["disk:data"],
        layout: "mirror",
        state: "degraded",
        missingDisks: [{ id: "disk:gone", ...half }],
      }),
    ],
  };

  it("replaces the missing disk of a mirror with one at least as large", async () => {
    const plan = storagePlan("plan:replace", {
      kind: "replace_disk",
      layout: "mirror",
      disks: [planned("disk:large", { model: "WDC WD10EZEX" })],
      confirmationPhrase: "ERASE k:large",
    });
    const sent = serveSettings({ ...degraded, plan });
    openSettings("storage");
    expect(await screen.findByText("缺少硬盘")).toBeVisible();
    expect(screen.getByText("Btrfs · 镜像（RAID 1） · 2 块硬盘")).toBeVisible();
    expect(screen.getByText("在更换硬盘之前，新写入的数据只有一份。")).toBeVisible();
    const members = within(screen.getByRole("list", { name: "组成数据卷的硬盘" })).getAllByRole("listitem");
    expect(members.map((member) => member.textContent)).toEqual([
      "ST500DM002-1BD142disk:data466 GiB",
      "ST500DM002-1BD142缺少disk:gone466 GiB",
    ]);
    // Only a replacement fits a mirror without a disk.
    expect(offers()).toEqual(["更换硬盘…"]);

    await press("更换硬盘…");
    const replacing = wizard("更换硬盘");
    expect(
      replacing.getByText("替换缺少的 ST500DM002-1BD142（disk:gone）。选择一块不小于 466 GiB 的硬盘："),
    ).toBeVisible();
    expect(replacing.getByRole("radio", { name: /WDC WD10EZEX/ })).toBeChecked();
    expect(replacing.getByRole("radio", { name: /Small SSD.*容量小于缺少的硬盘/ })).toBeDisabled();
    await press("生成计划");
    expect(await replacing.findByText("ST500DM002-1BD142（disk:gone）")).toBeVisible();
    expect(sent.plans).toEqual([{ diskIds: ["disk:large"] }]);
    await run(
      "ERASE k:large",
      "WDC WD10EZEX 上的全部分区和数据将被永久清除，然后替换缺少的硬盘并重建镜像。数据卷上已有的文件不受影响。",
      "清除硬盘并重建镜像",
    );
    expect(await replacing.findByText("硬盘已更换")).toBeVisible();
  });

  it("says why the device refuses to make one", async () => {
    serveSettings(degraded);
    server.use(http.post("/api/v1/storage/plans", ({ response }) => response(422).json(apiError("disk_too_small"))));
    openSettings("storage");
    await press("更换硬盘…");
    await press("生成计划");
    expect(await screen.findByText("这块硬盘比缺少的硬盘小，请换一块容量不小于它的硬盘。")).toBeVisible();
  });

  it("is followed when it runs on the device as the page comes back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const plan = storagePlan("plan:run", { kind: "replace_disk", state: "running", step: "replace", progress: 52 });
    const sent = serveSettings({ ...degraded, unfinished: [plan], operation: { ...plan, state: "succeeded" } });
    openSettings("storage");
    expect(await screen.findByText("正在重建 52%")).toBeVisible();
    expect(screen.getByRole("progressbar", { name: "重建" })).toHaveAttribute("aria-valuenow", "52");
    expect(screen.getByText(/关闭这个窗口或页面不会打断它/)).toBeVisible();
    expect(offers()).toEqual([]);
    await advance(1500);
    expect(await screen.findByText("硬盘已更换")).toBeVisible();
    expect(sent.requests).toEqual(["GET /api/v1/operations/plan%3Arun"]);
  });

  it("is offered again after it stopped on the device, with the reason each time", async () => {
    const plan = storagePlan("plan:stopped", { state: "needs_attention", step: "mount", failure: "power was lost" });
    const answers = {
      unfinished: [plan],
      plan,
      executeFails: true,
      operation: { ...plan, failure: "disk identity changed after planning" },
    };
    const sent = serveSettings(answers);
    server.use(
      http.get("/api/v1/storage/plans", ({ response }) =>
        response.untyped(HttpResponse.json(apiError("state_unavailable"), { status: 503 })),
      ),
    );
    openSettings("storage");
    expect(await screen.findByText("无法读取未完成的存储操作。点“刷新存储状态”重试。")).toBeVisible();
    expect(screen.queryByRole("button", { name: "查看并处理" })).toBeNull();
    server.use(http.get("/api/v1/storage/plans", ({ response }) => response(200).json({ items: [plan] })));
    await refresh();
    expect(await heading("上次的存储操作没有完成")).toBeVisible();
    expect(
      screen.getByText("创建数据卷在“挂载”这一步停下了。可以查看原因并重试，已经完成的步骤不会重做。"),
    ).toBeVisible();
    await press("查看并处理");
    // The runbooks name the state as the device does.
    expect(screen.getByText("需要人工处理 · needs_attention")).toBeVisible();
    expect(screen.getByText(/^创建数据卷在“挂载”这一步停下了：power was lost。/)).toBeVisible();
    await press("重试");
    expect(await screen.findByText(/：disk identity changed after planning。/)).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    answers.executeFails = false;
    await press("重试");
    expect(await screen.findByText("数据卷已创建")).toBeVisible();
    const execute = "POST /api/v1/storage/plans/plan%3Astopped/execute";
    expect(sent.requests).toEqual([execute, "GET /api/v1/operations/plan%3Astopped", execute]);
  });
});

// A request to run a plan erases disks. When its answer is lost, only the
// device knows whether it runs: the page asks, and never sends it again.
describe("a plan run without an answer", () => {
  const plan = storagePlan("plan:receipt", { state: "needs_attention", step: "mount", failure: "power was lost" });
  const execute = "POST /api/v1/storage/plans/plan%3Areceipt/execute";
  const read = "GET /api/v1/operations/plan%3Areceipt";

  // answering lets a test answer the request to run the plan and the reads
  // of it, and records both.
  function answering(answer: (request: Request) => Response) {
    const asked: string[] = [];
    const record = ({ request }: { request: Request }) => {
      asked.push(`${request.method} ${pathOf(request)}`);
      return answer(request);
    };
    serveSettings({ unfinished: [plan] });
    server.use(
      http.untyped.post("/api/v1/storage/plans/:planId/execute", record),
      http.untyped.get("/api/v1/operations/:operationId", record),
    );
    return asked;
  }
  const rerun = async () => {
    const settings = openSettings("storage");
    await press("查看并处理");
    await press("重试");
    return settings;
  };

  it("waits for the device to say how it ended, across windows, and offers nothing else", async () => {
    let answer = () => HttpResponse.error();
    const asked = answering(() => answer());
    const settings = await rerun();
    expect(await screen.findByText("执行结果待确认")).toBeVisible();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("尚不能确认这项计划是否已执行"));
    settings.show({ open: false });
    settings.show({ open: true });
    await openSection("存储");
    expect(offers()).toEqual(["收起向导，查看存储概况"]);
    answer = () => HttpResponse.json(apiError("not_found"), { status: 404 });
    await refresh();
    await waitFor(() => expect(asked).toHaveLength(3));

    await press("收起向导，查看存储概况");
    expect(screen.getByRole("heading", { name: "存储操作结果待确认" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "上次读取未发现数据卷" })).toBeVisible();
    expect(offers()).toEqual(["查看待确认计划"]);
    await press("查看待确认计划");
    expect(screen.getByText("执行结果待确认")).toBeVisible();
    await press("收起向导，查看存储概况");
    const converting = volume({ conversion: { state: "waiting", convertedBytes: 80, totalBytes: 200 } });
    server.use(http.get("/api/v1/volumes", ({ response }) => response(200).json({ items: [converting] })));
    await refresh();
    expect(await screen.findByText("转换为单盘已暂停")).toBeVisible();
    expect(offers()).toEqual(["查看待确认计划"]);

    answer = () => HttpResponse.json({ ...plan, state: "succeeded" });
    await refresh();
    expect(await screen.findByText("数据卷已创建")).toBeVisible();
    expect(asked).toEqual([execute, read, read, read, read]);
  });

  it.each<{ says: string; device: Partial<StoragePlan>; offered: string[] }>([
    {
      says: "没有收到执行结果。刚才核对时，设备还没有开始执行这项计划。",
      device: { state: "confirmed" },
      offered: ["取消计划", "清除硬盘并创建数据卷"],
    },
    // The device keeps a plan whose time ran out as confirmed until it is asked to run it.
    { says: "计划已过期", device: { state: "confirmed", expiresAt: "2000-01-01T00:00:00Z" }, offered: ["重新开始"] },
    { says: "计划已取消", device: { state: "cancelled" }, offered: ["重新开始"] },
    { says: "正在挂载数据卷…", device: { state: "running" }, offered: [] },
  ])("goes on from what the device says: $says", async ({ says, device, offered }) => {
    const asked = answering(({ method }) =>
      method === "POST" ? HttpResponse.error() : HttpResponse.json({ ...plan, ...device }),
    );
    await rerun();
    expect(await screen.findByText(says)).toBeVisible();
    expect(offers()).toEqual(offered);
    expect(asked).toEqual([execute, read]);
  });

  it("can be run again once the device says it has not started", async () => {
    let answer = () => HttpResponse.error();
    const asked = answering(({ method }) =>
      method === "POST" ? answer() : HttpResponse.json({ ...plan, state: "confirmed" }),
    );
    await rerun();
    // The plan is a confirmed one now, whose answer can be lost as well.
    await press("清除硬盘并创建数据卷");
    await waitFor(() => expect(asked).toEqual([execute, read, execute, read]));
    expect(await screen.findByText(/设备还没有开始执行这项计划/)).toBeVisible();
    answer = () => HttpResponse.json({ ...plan, state: "succeeded" });
    await press("清除硬盘并创建数据卷");
    expect(await screen.findByText("数据卷已创建")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(asked).toEqual([execute, read, execute, read, execute]);
  });

  it("is not in doubt when the device refused it", async () => {
    const asked = answering(() => HttpResponse.json(apiError("plan_state_conflict"), { status: 409 }));
    await rerun();
    expect(await screen.findByText(/另一个存储计划正在执行，或这个计划已被取消、取代/)).toBeVisible();
    expect(offers()).toEqual(["关闭", "重试"]);
    expect(asked).toEqual([execute]);
  });

  const headers = { "Content-Type": "application/json" };
  const { id, kind } = plan;

  it.each([
    ["nothing", () => HttpResponse.error()],
    ["a gateway's error", () => new HttpResponse(null, { status: 502 })],
    ["half an answer", () => new HttpResponse('{"id":', { status: 202, headers })],
    ["an incomplete plan", () => HttpResponse.json({ id, kind, state: "succeeded" }, { status: 202 })],
    ["another plan", () => HttpResponse.json({ ...plan, id: "plan:other", state: "succeeded" }, { status: 202 })],
  ])("takes %s for no answer, to the run and to a read", async (_, unusable) => {
    let answer = unusable;
    const asked = answering(() => answer());
    const { result } = renderHook(() => useStoragePlan(useStoragePlanSlot()));
    act(() => result.current.resume(plan));
    await act(() => result.current.execute());
    expect(result.current.awaitingReceipt).toBe(true);
    await act(() => result.current.execute());
    answer = () => HttpResponse.json({ ...plan, state: "succeeded" });
    await act(() => result.current.checkReceipt());
    expect(result.current.plan?.state).toBe("succeeded");
    expect(asked).toEqual([execute, read, read]);
  });

  it("is no longer read once the desktop closes, nor shown on the next one", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const asked = answering(() => HttpResponse.json({ ...plan, state: "running" }));
    const desktop = () => renderHook(() => useStoragePlan(useStoragePlanSlot()));
    const { result, unmount } = desktop();
    act(() => result.current.resume({ ...plan, state: "running" }));
    // Nor does another plan found on the device take its place.
    act(() => result.current.resume(storagePlan("plan:other", { state: "running" })));
    await advance(1500);
    await waitFor(() => expect(asked).toEqual([read]));
    unmount();
    expect(desktop().result.current.plan).toBeUndefined();
    await advance(6000);
    expect(asked).toEqual([read]);
  });
});

describe("reading the data volume", () => {
  const list = (...items: Volume[]) => Response.json({ items });
  const failure = (status = 503, code = "state_unavailable") => Response.json(apiError(code), { status });
  const used = (percent: number, fields: Partial<Volume> = {}) =>
    volume({ capacityBytes: 100 * GiB, availableBytes: (100 - percent) * GiB, ...fields });
  const retry = () => press("重新读取数据卷");

  // reading answers each read with the next answer, and the rest with the last.
  function reading(...answers: (() => Response | Promise<Response>)[]) {
    let reads = 0;
    serveSettings();
    server.use(
      http.untyped.get("/api/v1/volumes", () => {
        reads++;
        return answers[Math.min(reads, answers.length) - 1]();
      }),
    );
    return () => reads;
  }

  it("offers another try after a failure, and shows one result in 概览 and 存储", async () => {
    const reads = reading(failure, () => list(used(39)));
    openSettings("overview");
    expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法读取数据卷状态");
    await retry();
    await press(/61\.0 GiB 可用/);
    expect(volumeMeter()).toHaveAttribute("aria-valuenow", "39");
    expect(reads()).toBe(2);
  });

  it.each([
    ["fails", failure, "服务暂时不可用"],
    ["has no list", () => Response.json({ items: null }), "服务返回的内容不完整"],
    ["may be incomplete", () => Response.json({ items: [], partial: true }), "服务返回的内容不完整"],
    ["has another status", () => Response.json({ items: [] }, { status: 201 }), "服务返回的内容不完整"],
    ["names no volume", () => list(volume({ id: "" })), "服务返回的内容不完整"],
  ])("does not take an answer for an empty device when it %s", async (_, answer, says) => {
    reading(answer, () => list());
    openSettings("storage");
    expect(await screen.findByRole("alert")).toHaveTextContent(says);
    expect(offers()).toEqual(["重新读取数据卷"]);
    await retry();
    expect(await screen.findByRole("button", { name: "初始化数据卷…" })).toBeEnabled();
  });

  it("marks the last result as past after a failure, and drops it once access is refused", async () => {
    reading(
      () => list(used(39)),
      () => Response.json({ items: [{ ...used(10), conversion: { state: "running" } }] }),
      () => failure(403, "forbidden"),
      failure,
      () => list(used(45)),
    );
    openSettings("storage");
    expect(await screen.findByText("在线")).toBeVisible();
    await refresh();
    expect(await screen.findByText("上次：在线")).toBeVisible();
    expect(volumeMeter()).toHaveAttribute("aria-valuenow", "39");
    expect(offers()).toEqual(["重新读取数据卷"]);
    await retry();
    expect(await screen.findByText(/没有权限执行这项操作/)).toBeVisible();
    expect(screen.queryByRole("meter")).toBeNull();
    await retry();
    expect(await screen.findByText(/服务暂时不可用/)).toBeVisible();
    expect(screen.queryByRole("meter")).toBeNull();
    await retry();
    expect(await screen.findByText("在线")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  const tab = (hidden: boolean) => async () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
    fireEvent(document, new Event("visibilitychange"));
  };

  it.each([
    { left: "for another section", leave: () => openSection("我的账号"), back: () => openSection("存储") },
    { left: "for another browser tab", leave: tab(true), back: tab(false) },
  ])("does not offer to erase disks by an empty result from before it was left $left", async ({ leave, back }) => {
    const fresh = deferred<Response>();
    reading(
      () => list(),
      () => fresh.promise,
    );
    openSettings("storage");
    expect(await screen.findByRole("button", { name: "初始化数据卷…" })).toBeEnabled();
    await leave();
    await back();
    expect(await heading("上次读取未发现数据卷")).toBeVisible();
    expect(offers()).toEqual([]);
    fresh.resolve(list());
    expect(await screen.findByRole("button", { name: "初始化数据卷…" })).toBeEnabled();
  });

  it("shows nothing of the session before", async () => {
    const fresh = deferred<Response>();
    reading(
      () => list(used(10)),
      () => fresh.promise,
    );
    const settings = openSettings("storage");
    await screen.findByText("在线");
    const signedIn = session({ role: "member" }, { csrfToken: "csrf-member" });
    setSession(signedIn);
    settings.show({ signedIn });
    expect(screen.queryByRole("meter")).toBeNull();
    fresh.resolve(list(used(39)));
    await waitFor(() => expect(volumeMeter()).toHaveAttribute("aria-valuenow", "39"));
  });

  it("follows a conversion, and says how long it still takes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const converted = (percent: number) => () =>
      list(volume({ layout: "mirror", conversion: { state: "running", convertedBytes: percent, totalBytes: 100 } }));
    reading(converted(20), converted(20), converted(20), converted(20), converted(60));
    openSettings("storage");
    const progress = await screen.findByRole("progressbar", { name: "转换为镜像" });
    expect(progress).toHaveAttribute("aria-valuenow", "20");
    for (let polls = 0; polls < 4; polls++) await advance(5000);
    expect(progress).toHaveAttribute("aria-valuenow", "60");
    expect(screen.getByText(/预计还需约 1 分钟/)).toBeVisible();
  });

  it("gives up on a read without an answer after half a minute", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    reading(
      () => new Promise<Response>(() => {}),
      () => list(used(39)),
    );
    openSettings("storage");
    await advance(29_000);
    expect(screen.queryByRole("alert")).toBeNull();
    await advance(2000);
    expect(screen.getByRole("alert")).toHaveTextContent("读取数据卷超时。");
    await retry();
    expect(await screen.findByText("在线")).toBeVisible();
  });
});

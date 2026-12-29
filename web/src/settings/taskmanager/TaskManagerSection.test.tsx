import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { expect, it, vi } from "vitest";

import type { TaskManagerDeviceResponse, TaskManagerMetricStatus } from "../../api.generated";
import { taskManagerDevice as device, taskManagerTasks as tasks } from "../../test/fixtures";
import { type TaskManagerSamples, taskManagerHandlers } from "../../test/handlers/taskmanager";
import { http, server } from "../../test/server";
import { TaskManagerSection } from "./TaskManagerSection";

// open shows the task manager with samples, on its first observation.
async function open(samples: TaskManagerSamples = {}) {
  server.use(...taskManagerHandlers(samples));
  render(<TaskManagerSection />);
  await screen.findByRole("img", { name: "CPU 使用率，最近 1 个采样的趋势" });
}
const press = async (name: string) => userEvent.click(await screen.findByRole("button", { name }));
const processes = () =>
  within(screen.getByRole("table"))
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell")[0].textContent);

// MSW answers on the real clock; the fake one only drives the polling.
const useFakePolling = () => vi.useFakeTimers({ shouldAdvanceTime: true });
const nextRead = () => act(() => vi.advanceTimersByTimeAsync(2000));

// The graph draws its grid, then the area under the line, then the line.
const cpuLine = async (samples: number) => {
  const graph = await screen.findByRole("img", { name: `CPU 使用率，最近 ${samples} 个采样的趋势` });
  return graph
    .querySelectorAll("path")[2]
    .getAttribute("d")!
    .replace(/[\d.,]+/g, "");
};

it("shows what each kind of device is doing", async () => {
  await open();
  const pages = {
    CPU: ["Test CPU", "8 个逻辑核心 · 整机总容量为 100%", "25.0%"],
    GPU: ["Test GPU", "驱动 test"],
    NPU: ["未检测到设备"],
    内存: ["2.0 KiB / 8.0 KiB", "6.0 KiB"],
    网络: ["eth0", "物理接口", "1.0 KiB/s", "512 B/s", "累计接收 2.0 KiB", "累计发送 1.0 KiB"],
    硬盘: ["Test SSD", "8.0 KiB · 固态硬盘 · disk:1", "2.0 KiB/s", "1.0 KiB/s"],
    总览: ["25.0%", "2.0 KiB / 8.0 KiB", "未检测到设备"],
  };
  for (const [page, texts] of Object.entries(pages)) {
    await press(page);
    for (const text of texts) expect(screen.getAllByText(text).length, `${page}: ${text}`).toBeGreaterThan(0);
  }
});

it("lists the running services, and the processes by use and by name", async () => {
  await open();
  await press("服务与进程");
  expect(await screen.findByText("a-nas.service")).toBeVisible();
  await press("进程");
  // One without a reading comes last either way.
  const sorted = {
    "CPU 占用": [
      ["two", "ten", "unknown"],
      ["ten", "two", "unknown"],
    ],
    内存占用: [
      ["two", "ten", "unknown"],
      ["ten", "two", "unknown"],
    ],
    硬盘读取速度: [
      ["two", "ten", "unknown"],
      ["ten", "two", "unknown"],
    ],
    硬盘写入速度: [
      ["ten", "two", "unknown"],
      ["two", "ten", "unknown"],
    ],
  };
  expect(processes()).toEqual(["ten", "two", "unknown"]);
  for (const [column, [first, second]] of Object.entries(sorted)) {
    await press(column);
    expect(processes(), column).toEqual(first);
    await press(column);
    expect(processes(), `${column} again`).toEqual(second);
  }
  const search = screen.getByRole("searchbox", { name: "搜索进程名称或 PID" });
  await userEvent.type(search, "10");
  expect(processes()).toEqual(["ten"]);
  expect(screen.getAllByRole("row")[1]).toHaveTextContent("ten1010.0%128 B128 B/s10 B/s");
  await userEvent.type(search, "missing");
  expect(screen.getByText("没有匹配的进程")).toBeVisible();
});

it("keeps the trend, the chosen page and the process list's choices while the other board shows", async () => {
  useFakePolling();
  await open();
  await press("CPU");
  await press("服务与进程");
  await press("进程");
  await userEvent.type(screen.getByRole("searchbox"), "t");
  await press("内存占用");
  await press("设备运行状态");
  expect(screen.getByRole("button", { name: "CPU" })).toHaveAttribute("aria-pressed", "true");
  expect(await screen.findByRole("img", { name: "CPU 使用率，最近 1 个采样的趋势" })).toBeVisible();
  await press("服务与进程");
  expect(await screen.findByRole("button", { name: "进程" })).toHaveAttribute("aria-pressed", "true");
  expect(processes()).toEqual(["two", "ten"]);
  // A choice for one list does not silently apply to the other.
  await press("运行中的服务");
  expect(screen.getByRole("searchbox")).toHaveValue("");
  expect(screen.getByRole("columnheader", { name: "CPU 占用" })).toHaveAttribute("aria-sort", "descending");
});

it("draws the trend, with a gap where observations stopped", async () => {
  useFakePolling();
  const samples: TaskManagerSamples = { device };
  await open(samples);
  samples.device = { ...device, observedAt: "2026-10-15T10:00:02Z" };
  await nextRead();
  expect(await cpuLine(2)).toBe("M L");
  samples.device = { ...device, observedAt: "2026-10-15T10:00:12Z" };
  await nextRead();
  expect(await cpuLine(3)).toBe("M L M");
});

it("reads again after a failed first read, and keeps the last data through a later failure", async () => {
  useFakePolling();
  const offline = () =>
    server.use(
      http.get("/api/v1/task-manager/device", () => HttpResponse.error()),
      http.get("/api/v1/task-manager/tasks", () => HttpResponse.error()),
    );
  offline();
  render(<TaskManagerSection />);
  expect(await screen.findByRole("heading", { name: "暂时无法读取" })).toBeVisible();
  server.use(...taskManagerHandlers());
  await press("重试");
  await screen.findByRole("img", { name: "CPU 使用率，最近 1 个采样的趋势" });
  expect(screen.queryByRole("alert")).toBeNull();
  offline();
  await nextRead();
  expect(await screen.findByRole("alert")).toHaveTextContent("连接中断，正在显示上次成功读取的数据");
  expect(screen.getAllByText("25.0%")).toHaveLength(2);
});

it("says when services cannot be read, which is not an empty list", async () => {
  await open({ tasks: { ...tasks, services: { status: "unavailable", items: [] } } });
  await press("服务与进程");
  expect(await screen.findByText("暂时无法读取")).toBeVisible();
  expect(screen.queryByText("没有运行中的服务")).toBeNull();
});

it("says when network totals are incomplete and when there is no disk", async () => {
  await open({
    device: {
      ...device,
      network: { status: "partial", items: device.network.items },
      disks: { status: "available", items: [] },
    },
  });
  expect(screen.getAllByText("数据不完整")).toHaveLength(1);
  await press("硬盘");
  expect(screen.getByText("未检测到硬盘")).toBeVisible();
});

it.each<[TaskManagerMetricStatus, string]>([
  ["unsupported", "当前驱动不提供此指标"],
  ["unavailable", "暂时无法读取"],
])("explains a GPU metric that is missing while others are there (%s)", async (usageStatus, reason) => {
  const gpu: TaskManagerDeviceResponse["gpu"]["items"][number] = {
    ...device.gpu.items[0],
    status: "partial",
    usageStatus,
    memoryUsedStatus: "available",
    memoryTotalStatus: "available",
    memoryUsedBytes: 1024,
    memoryTotalBytes: 4096,
  };
  await open({ device: { ...device, gpu: { status: "partial", items: [gpu] } } });
  await press("GPU");
  expect(screen.getByText(reason)).toBeVisible();
  expect(screen.getByText("1.0 KiB")).toBeVisible();
  expect(screen.getByText("4.0 KiB")).toBeVisible();
});

const temperatures = (name: string) =>
  Array.from(screen.getByRole("region", { name }).querySelectorAll("div > div")).map((tile) => tile.textContent);

it("shows every temperature with its limit, and the CPU temperature over time", async () => {
  await open();
  const region = within(screen.getByRole("region", { name: "温度与风扇" }));
  expect(region.getByRole("meter", { name: "CPU温度" })).toHaveAttribute("aria-valuenow", "52");
  expect(region.getByRole("meter", { name: "Test SSD温度" })).toHaveAttribute("aria-valuetext", "41 °C");
  expect(temperatures("温度与风扇")).toEqual(expect.arrayContaining(["Test GPUGPU驱动不提供", "风扇 2转速2,700RPM"]));
  await press("CPU");
  expect(screen.getByRole("img", { name: "CPU 温度，最近 1 个采样的趋势" })).toBeVisible();
  expect(screen.getByText("90 °C 以上偏高")).toBeVisible();
  await press("GPU");
  expect(screen.getByText("当前驱动不提供温度")).toBeVisible();
  await press("硬盘");
  expect(screen.getByRole("meter", { name: "Test SSD温度" })).toBeVisible();
});

it("gives an integrated GPU the CPU's temperature and says when there is none", async () => {
  await open({
    device: {
      ...device,
      cpu: { ...device.cpu, temperature: null },
      gpu: { status: "partial", items: [{ ...device.gpu.items[0], integrated: true }] },
      disks: { status: "available", items: [{ ...device.disks.items[0], temperature: null }] },
      fans: { status: "absent", items: [] },
    },
  });
  // Without a fan sensor the section is about temperatures alone.
  expect(temperatures("温度")).toEqual(
    expect.arrayContaining(["CPU处理器未检测到传感器", "核显集成显卡与 CPU 相同", "Test SSD固态硬盘暂无读数"]),
  );
  await press("CPU");
  expect(screen.getByText("未检测到 CPU 温度传感器")).toBeVisible();
  await press("GPU");
  expect(screen.getByText("与 CPU 相同")).toBeVisible();
  await press("硬盘");
  expect(screen.getByText("暂无温度读数")).toBeVisible();
});

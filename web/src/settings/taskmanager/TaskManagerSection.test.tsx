import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { onSessionEnded } from "../../api/client";
import type { Session, TaskManagerDeviceResponse, TaskManagerMetricStatus } from "../../api.generated";
import { deferred } from "../../test/deferred";
import { taskManagerDevice as device, taskManagerTasks as tasks } from "../../test/fixtures";
import { type TaskManagerSamples, taskManagerHandlers } from "../../test/handlers/taskmanager";
import { apiError, http, server } from "../../test/server";
import { SettingsPanel, type SettingsSection } from "../SettingsPanel";

vi.mock("../AvatarDialog", () => ({ AvatarDialog: () => null }));
vi.mock("../TerminalSection", () => ({ TerminalSection: () => null }));

const session: Session = {
  csrfToken: "test",
  expiresAt: "2026-10-20T00:00:00Z",
  user: {
    id: "user:alice",
    username: "alice",
    role: "member",
    status: "active",
    createdAt: device.observedAt,
    mustChangePassword: false,
  },
};
function Panel() {
  const [section, setSection] = useState<SettingsSection>("overview");
  return (
    <SettingsPanel
      session={session}
      section={section}
      onSectionChange={setSection}
      host={{ loading: true, refreshing: false, disconnected: false, refresh: vi.fn() }}
      storagePlan={{}}
      onUserChange={vi.fn()}
      onLogout={vi.fn()}
    />
  );
}
// serve answers the task manager's samples, and the settings window's own reads:
// the data volumes, which it shows on 概览 before 任务管理器 is opened, and
// whether the device has the cloak on, which it is not here.
function serve(samples: TaskManagerSamples = {}) {
  server.use(
    http.get("/api/v1/volumes", ({ response }) => response(200).json({ items: [] })),
    http.get("/api/v1/cloak/status", ({ response }) => response(503).json(apiError("cloak_unavailable"))),
    ...taskManagerHandlers(samples),
  );
}
afterEach(() => {
  vi.useRealTimers();
});

it("lets a member navigate every device page and view services and processes", async () => {
  serve();
  render(<Panel />);
  fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
  expect(await screen.findByRole("img", { name: /CPU 使用率，最近/ })).toBeTruthy();
  for (const tab of ["CPU", "GPU", "NPU", "内存", "网络", "硬盘", "总览"]) {
    fireEvent.click(screen.getByRole("button", { name: tab }));
    expect(screen.getByRole("button", { name: tab }).getAttribute("aria-pressed")).toBe("true");
  }
  fireEvent.click(screen.getByRole("button", { name: "GPU" }));
  expect(screen.getByText("Test GPU")).toBeTruthy();
  expect(screen.getAllByText("当前驱动不提供此指标").length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("button", { name: "NPU" }));
  expect(screen.getByText("未检测到设备")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "服务与进程" }));
  expect(await screen.findByText("a-nas.service")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "进程" }));
  const rows = () =>
    within(screen.getByRole("table"))
      .getAllByRole("row")
      .slice(1)
      .map((row) => within(row).getAllByRole("cell")[0].textContent);
  expect(rows()).toEqual(["ten", "two", "unknown"]);
  fireEvent.click(screen.getByRole("button", { name: "CPU 占用" }));
  expect(rows()).toEqual(["two", "ten", "unknown"]);
  fireEvent.click(screen.getByRole("button", { name: "内存占用" }));
  expect(rows()).toEqual(["two", "ten", "unknown"]);
  fireEvent.click(screen.getByRole("button", { name: "内存占用" }));
  expect(rows()).toEqual(["ten", "two", "unknown"]);
  for (const column of ["硬盘读取速度", "硬盘写入速度"]) {
    fireEvent.click(screen.getByRole("button", { name: column }));
    expect(rows()).toEqual(column === "硬盘读取速度" ? ["two", "ten", "unknown"] : ["ten", "two", "unknown"]);
    fireEvent.click(screen.getByRole("button", { name: column }));
    expect(rows()).toEqual(column === "硬盘读取速度" ? ["ten", "two", "unknown"] : ["two", "ten", "unknown"]);
  }
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "10" } });
  expect(rows()).toEqual(["ten"]);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "missing" } });
  expect(screen.getByText("没有匹配的进程")).toBeTruthy();
});

it("cancels the device request when Settings is minimized and reads once when restored", async () => {
  serve();
  let reads = 0;
  let pending: AbortSignal | undefined;
  const slow = deferred();
  server.use(
    http.get("/api/v1/task-manager/device", async ({ request, response }) => {
      if (++reads === 1) {
        pending = request.signal;
        await slow.promise;
      }
      return response(200).json(device);
    }),
  );
  const frame = (hidden: boolean) => (
    <div data-window-id="settings" hidden={hidden}>
      <Panel />
    </div>
  );
  const { rerender } = render(frame(false));
  try {
    fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
    await waitFor(() => expect(pending).toBeDefined());
    rerender(frame(true));
    await waitFor(() => expect(pending?.aborted).toBe(true));
    expect(reads).toBe(1);
    rerender(frame(false));
    expect(await screen.findByRole("img", { name: /CPU 使用率，最近 1 个/ })).toBeTruthy();
    expect(reads).toBe(2);
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    slow.resolve();
  }
});

it("retains observations and CPU detail during the same Task Manager visit without polling devices in the other board", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  serve();
  let deviceReads = 0;
  let taskReads = 0;
  const sampleTime = Date.parse(device.observedAt);
  server.use(
    http.get("/api/v1/task-manager/device", ({ response }) => {
      const index = deviceReads++;
      const offset = index * 2000 + (index >= 2 ? 6000 : 0);
      return response(200).json({ ...device, observedAt: new Date(sampleTime + offset).toISOString() });
    }),
    http.get("/api/v1/task-manager/tasks", ({ response }) => {
      taskReads++;
      return response(200).json(tasks);
    }),
  );
  render(<Panel />);
  fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
  await screen.findByRole("img", { name: /CPU 使用率，最近 1 个/ });
  fireEvent.click(screen.getByRole("button", { name: "CPU" }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  await screen.findByRole("img", { name: /CPU 使用率，最近 2 个/ });
  expect(taskReads).toBe(0);

  fireEvent.click(screen.getByRole("button", { name: "服务与进程" }));
  await screen.findByText("a-nas.service");
  expect(screen.queryByRole("img", { name: /CPU 使用率，最近/, hidden: true })).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6000);
  });
  expect(deviceReads).toBe(2);

  fireEvent.click(screen.getByRole("button", { name: "设备运行状态" }));
  expect(screen.getByRole("button", { name: "CPU" }).getAttribute("aria-pressed")).toBe("true");
  const graph = await screen.findByRole("img", { name: /CPU 使用率，最近 3 个/ });
  const line = graph.querySelectorAll("path")[2]?.getAttribute("d");
  expect(line?.match(/M/g)).toHaveLength(2);
  expect(line?.match(/L/g)).toHaveLength(1);
  expect(deviceReads).toBe(3);
});

it("restores the current process controls on fresh data and resets them when leaving Task Manager", async () => {
  serve();
  let taskReads = 0;
  const fresh = deferred();
  server.use(
    http.get("/api/v1/task-manager/tasks", async ({ response }) => {
      if (++taskReads !== 2) return response(200).json(tasks);
      await fresh.promise;
      return response(200).json({
        ...tasks,
        processes: {
          ...tasks.processes,
          items: tasks.processes.items.map((item) => (item.name === "ten" ? { ...item, name: "ten-new" } : item)),
        },
      });
    }),
  );
  render(<Panel />);
  const settings = within(screen.getByRole("navigation", { name: "设置分区" }));
  const boards = () => within(screen.getByRole("navigation", { name: "任务管理器板块" }));
  const memorySort = () => screen.getByRole("button", { name: "内存占用" });
  const processTab = () => screen.getByRole("button", { name: "进程" });
  fireEvent.click(settings.getByRole("button", { name: "任务管理器" }));
  await screen.findByRole("img", { name: /CPU 使用率，最近 1 个/ });
  fireEvent.click(boards().getByRole("button", { name: "服务与进程" }));
  await screen.findByText("a-nas.service");
  fireEvent.click(processTab());
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "t" } });
  fireEvent.click(memorySort());
  fireEvent.click(memorySort());
  fireEvent.click(boards().getByRole("button", { name: "设备运行状态" }));
  await screen.findByRole("img", { name: /CPU 使用率，最近 1 个/ });
  expect(screen.queryByRole("table", { hidden: true })).toBeNull();

  try {
    fireEvent.click(boards().getByRole("button", { name: "服务与进程" }));
    await waitFor(() => expect(taskReads).toBe(2));
    expect(screen.queryByRole("table", { hidden: true })).toBeNull();
    fresh.resolve();
    expect(await screen.findByText("ten-new")).toBeTruthy();
    expect(processTab().getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("t");
    expect(screen.getByRole("columnheader", { name: "内存占用" }).getAttribute("aria-sort")).toBe("ascending");
    const rows = within(screen.getByRole("table"))
      .getAllByRole("row")
      .slice(1)
      .map((row) => within(row).getAllByRole("cell")[0].textContent);
    expect(rows).toEqual(["ten-new", "two"]);

    // Choices for one list do not silently apply to the other.
    fireEvent.click(screen.getByRole("button", { name: "运行中的服务" }));
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("columnheader", { name: "CPU 占用" }).getAttribute("aria-sort")).toBe("descending");
    fireEvent.click(processTab());
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "two" } });

    fireEvent.click(settings.getByRole("button", { name: "概览" }));
    fireEvent.click(settings.getByRole("button", { name: "任务管理器" }));
    expect(await screen.findByRole("img", { name: /CPU 使用率，最近 1 个/ })).toBeTruthy();
    expect(boards().getByRole("button", { name: "设备运行状态" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(boards().getByRole("button", { name: "服务与进程" }));
    await screen.findByText("a-nas.service");
    expect(screen.getByRole("button", { name: "运行中的服务" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
  } finally {
    fresh.resolve();
  }
});

it("aborts both inactive boards and rejoins only accepted device samples after a read retry", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  serve();
  const oldDevice = deferred();
  const oldTasks = deferred();
  let deviceSignal: AbortSignal | undefined;
  let taskSignal: AbortSignal | undefined;
  let reads = 0;
  const sampleTime = Date.parse(device.observedAt);
  server.use(
    http.get("/api/v1/task-manager/device", async ({ request, response }) => {
      if (++reads === 1) return response(200).json(device);
      if (reads === 2) {
        deviceSignal = request.signal;
        await oldDevice.promise;
        return response(200).json({
          ...device,
          observedAt: new Date(sampleTime + 2000).toISOString(),
          cpu: { ...device.cpu, usagePercent: 99 },
        });
      }
      if (reads === 3) return HttpResponse.error();
      return response(200).json({
        ...device,
        observedAt: new Date(sampleTime + 8000).toISOString(),
        cpu: { ...device.cpu, usagePercent: 34 },
      });
    }),
    http.get("/api/v1/task-manager/tasks", async ({ request, response }) => {
      taskSignal = request.signal;
      await oldTasks.promise;
      return response(200).json(tasks);
    }),
  );
  render(<Panel />);
  try {
    fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
    await screen.findByRole("img", { name: /CPU 使用率，最近 1 个/ });
    fireEvent.click(screen.getByRole("button", { name: "CPU" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await waitFor(() => expect(deviceSignal).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "服务与进程" }));
    await waitFor(() => expect(taskSignal).toBeDefined());
    expect(deviceSignal?.aborted).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "设备运行状态" }));
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(taskSignal?.aborted).toBe(true);
    expect(screen.queryByRole("img", { name: /CPU 使用率，最近/ })).toBeNull();

    oldDevice.resolve();
    oldTasks.resolve();
    fireEvent.click(retry);
    await screen.findByRole("img", { name: /CPU 使用率，最近 2 个/ });
    expect(screen.getByText("34.0%")).toBeTruthy();
    expect(screen.queryByText("99.0%")).toBeNull();
    expect(screen.queryByText("a-nas.service")).toBeNull();
    expect(reads).toBe(4);
  } finally {
    oldDevice.resolve();
    oldTasks.resolve();
  }
});

it("keeps a failed service observation distinct from an empty running list", async () => {
  serve({ tasks: { ...tasks, services: { status: "unavailable", items: [] } } });
  render(<Panel />);
  fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
  fireEvent.click(screen.getByRole("button", { name: "服务与进程" }));
  expect(await screen.findByText("暂时无法读取")).toBeTruthy();
  expect(screen.queryByText("没有运行中的服务")).toBeNull();
});

it("offers first-load retry and uses the existing expired-session handler", async () => {
  const ended = vi.fn();
  const unsubscribe = onSessionEnded(ended);
  serve();
  server.use(
    http.get("/api/v1/task-manager/device", ({ response }) => response(401).json(apiError("authentication_required"))),
    http.get("/api/v1/task-manager/tasks", ({ response }) => response(401).json(apiError("authentication_required"))),
  );
  render(<Panel />);
  fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
  expect(await screen.findByRole("button", { name: "重试" })).toBeTruthy();
  expect(ended).toHaveBeenCalledOnce();
  server.use(...taskManagerHandlers());
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByRole("img", { name: /CPU 使用率，最近/ })).toBeTruthy();
  unsubscribe();
});

it("keeps last observed device data and an error after disconnect", async () => {
  // MSW answers on the real clock; the fake one only drives the polling.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  serve();
  render(<Panel />);
  fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
  await screen.findByRole("img", { name: /CPU 使用率，最近/ });
  expect(screen.queryByText("模拟数据")).toBeNull();
  // The connection drops: the next samples get no answer at all.
  server.use(
    http.get("/api/v1/task-manager/device", () => HttpResponse.error()),
    http.get("/api/v1/task-manager/tasks", () => HttpResponse.error()),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect((await screen.findByRole("alert")).textContent).toContain("连接中断");
  expect(screen.getAllByText("25.0%")).toHaveLength(2);
  expect(screen.queryByText(/观测于/)).toBeNull();
});
it("shows empty hardware groups explicitly and labels partial network totals", async () => {
  serve({
    device: {
      ...device,
      network: { status: "partial", items: device.network.items },
      disks: { status: "available", items: [] },
    },
  });
  render(<Panel />);
  fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
  await screen.findByRole("img", { name: /CPU 使用率，最近/ });
  expect(screen.getAllByText("数据不完整")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "硬盘" }));
  expect(screen.getByText("未检测到硬盘")).toBeTruthy();
});

it("leaves a graph gap when observations resume after an interruption", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const samples: TaskManagerSamples = { device };
  serve(samples);
  render(<Panel />);
  fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
  await screen.findByRole("img", { name: /CPU 使用率，最近 1 个/ });
  samples.device = { ...device, observedAt: "2026-10-15T10:00:10Z" };
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  // The graph draws its grid, then the area under the line, then the line.
  const graph = await screen.findByRole("img", { name: /CPU 使用率，最近 2 个/ });
  const path = graph.querySelectorAll("path")[2]?.getAttribute("d");
  expect(path?.match(/M/g)).toHaveLength(2);
  expect(path).not.toContain("L");
});
it.each<[TaskManagerMetricStatus, string]>([
  ["unsupported", "当前驱动不提供此指标"],
  ["unavailable", "暂时无法读取"],
])("explains a missing GPU metric while other metrics remain available (%s)", async (usageStatus, reason) => {
  serve({
    device: {
      ...device,
      gpu: {
        status: "partial",
        items: [
          {
            ...device.gpu.items[0],
            status: "partial",
            usageStatus,
            memoryUsedStatus: "available",
            memoryTotalStatus: "available",
            memoryUsedBytes: 1024,
            memoryTotalBytes: 4096,
          },
        ],
      },
    },
  });
  render(<Panel />);
  fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
  await screen.findByRole("img", { name: /CPU 使用率，最近/ });
  fireEvent.click(screen.getByRole("button", { name: "GPU" }));
  expect(screen.getByText(reason)).toBeTruthy();
  expect(screen.queryByText("暂无采样数据")).toBeNull();
});

it.each<TaskManagerDeviceResponse["dataSource"]>(["live", "simulated"])(
  "omits the data source and update row for %s observations",
  async (dataSource) => {
    serve({ device: { ...device, dataSource } });
    render(<Panel />);
    fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
    await screen.findByRole("img", { name: /CPU 使用率，最近/ });
    expect(screen.queryByText(/模拟数据|实时数据|观测于|每 2 秒/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "服务与进程" }));
    await screen.findByText("a-nas.service");
    expect(screen.queryByText(/模拟数据|实时数据|观测于|每 2 秒/)).toBeNull();
  },
);

it("shows every temperature with its limit, and the CPU temperature over time", async () => {
  serve();
  render(<Panel />);
  fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
  await screen.findByRole("img", { name: /CPU 使用率，最近/ });
  const temperatures = screen.getByRole("region", { name: "温度与风扇" });
  expect(within(temperatures).getByRole("meter", { name: "CPU温度" }).getAttribute("aria-valuenow")).toBe("52");
  expect(within(temperatures).getByRole("meter", { name: "Test SSD温度" }).getAttribute("aria-valuetext")).toBe(
    "41 °C",
  );
  expect(within(temperatures).getByText("驱动不提供")).toBeTruthy();
  const fan = within(temperatures).getByText("风扇 2").parentElement!;
  expect(fan.textContent).toBe("风扇 2转速2,700RPM");
  fireEvent.click(screen.getByRole("button", { name: "CPU" }));
  expect(screen.getByRole("img", { name: /CPU 温度，最近/ })).toBeTruthy();
  expect(screen.getByText("90 °C 以上偏高")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "GPU" }));
  expect(screen.getByText("当前驱动不提供温度")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "硬盘" }));
  expect(screen.getByRole("meter", { name: "Test SSD温度" })).toBeTruthy();
});

it("gives an integrated GPU the CPU's temperature and says when there is none", async () => {
  serve({
    device: {
      ...device,
      cpu: { ...device.cpu, temperature: null },
      gpu: { status: "partial", items: [{ ...device.gpu.items[0], integrated: true }] },
      disks: { status: "available", items: [{ ...device.disks.items[0], temperature: null }] },
      fans: { status: "absent", items: [] },
    },
  });
  render(<Panel />);
  fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
  await screen.findByRole("img", { name: /CPU 使用率，最近/ });
  // Without a fan sensor the section is about temperatures alone.
  const temperatures = screen.getByRole("region", { name: "温度" });
  expect(within(temperatures).getByText("未检测到传感器")).toBeTruthy();
  expect(within(temperatures).getByText("与 CPU 相同")).toBeTruthy();
  expect(within(temperatures).getByText("暂无读数")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "CPU" }));
  expect(screen.getByText("未检测到 CPU 温度传感器")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "GPU" }));
  expect(screen.getByText("与 CPU 相同")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "硬盘" }));
  expect(screen.getByText("暂无温度读数")).toBeTruthy();
});

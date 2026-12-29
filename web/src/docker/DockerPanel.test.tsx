import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { ContainerSnapshotResponse } from "../api.generated";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { app, appsHandlers } from "../test/handlers/apps";
import { container, containerSnapshot, dockerActions, dockerHandlers } from "../test/handlers/docker";
import { apiError, http, server } from "../test/server";
import { ContainerLogs, logFollowInterval } from "./ContainerLogs";
import { containerPollInterval, DockerPanel } from "./DockerPanel";

const snapshot = containerSnapshot({
  containers: [
    container("immich-server", {
      project: "a-nas-immich",
      status: "Up 2 days (healthy)",
      ports: [{ hostPort: 2283, containerPort: 2283, protocol: "tcp" }],
      usage: { cpuPercent: 3.1, memoryBytes: 1 << 30, memoryLimitBytes: 8 << 30 },
    }),
    container("immich-redis", { project: "a-nas-immich", state: "exited", status: "Exited (1) 2 hours ago" }),
    container("watchtower", { state: "exited", status: "Exited (0) 3 days ago" }),
  ],
  images: [
    {
      id: "sha256:immich-server",
      tags: ["ghcr.io/immich-app/immich-server:v2.7.2"],
      sizeBytes: 1_780_000_000,
      createdAt: "2026-09-20T00:00:00Z",
    },
    {
      id: "sha256:old",
      tags: ["ghcr.io/immich-app/immich-server:v2.6.0"],
      sizeBytes: 1_700_000_000,
      createdAt: "2026-08-20T00:00:00Z",
    },
  ],
});

// serve answers Docker with snapshot, Immich as the one installed app and a
// log line on every container; it returns the actions sent.
function serve(containers: ContainerSnapshotResponse = snapshot) {
  const actions = dockerActions();
  server.use(
    ...appsHandlers(() => [app("immich", { title: "Immich", webPort: 2283, state: "installed" })]),
    ...dockerHandlers(containers, {
      lines: [{ stream: "stderr", time: "2026-10-06T00:00:00Z", text: "redis: connection refused" }],
    }),
    actions.handler,
  );
  return actions.sent;
}

beforeEach(() => {
  setSession(session({}, { expiresAt: "2026-10-13T22:00:00Z" }));
});
afterEach(() => vi.unstubAllGlobals());

describe("DockerPanel", () => {
  it("groups containers under their App Center app and surfaces the crashed one", async () => {
    serve();
    const user = userEvent.setup();
    render(<DockerPanel />);

    const immich = await screen.findByRole("region", { name: "Immich" });
    expect(within(immich).getByText("1/2 个运行中")).toBeTruthy();
    const redis = within(immich).getByRole("article", { name: "容器 immich-redis" });
    expect(within(redis).getByText("异常退出")).toBeTruthy();
    expect(within(redis).getByText("2 小时前停止 · 退出码 1")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "独立容器" })).getByText("已停止")).toBeTruthy();

    const nav = screen.getByRole("navigation", { name: "Docker 导航" });
    await user.click(within(nav).getByRole("button", { name: /^需要关注/ }));
    expect(screen.getAllByRole("article").map((row) => row.getAttribute("aria-label"))).toEqual(["容器 immich-redis"]);

    await user.click(screen.getByRole("button", { name: "immich-redis" }));
    expect(screen.getByText("容器异常退出（退出码 1）")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "查看日志" }));
    expect(
      within(await screen.findByRole("log", { name: "immich-redis 日志" })).getByText("redis: connection refused"),
    ).toBeTruthy();
  });

  it("asks before stopping and names the app that will be affected", async () => {
    const actions = serve();
    const user = userEvent.setup();
    render(<DockerPanel />);

    const immichServer = await screen.findByRole("article", { name: "容器 immich-server" });
    await user.click(within(immichServer).getByRole("button", { name: "停止 immich-server" }));
    const confirm = screen.getByRole("dialog", { name: "确认停止 immich-server" });
    expect(within(confirm).getByText("Immich 的部分或全部功能会不可用，之后可以随时重新启动。")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(actions).toEqual([]);

    await user.click(within(immichServer).getByRole("button", { name: "停止 immich-server" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认停止" }));
    expect(actions).toEqual([{ id: snapshot.containers[0].id, action: "stop" }]);

    // Starting interrupts nothing, so it runs at once.
    await user.click(
      within(screen.getByRole("article", { name: "容器 watchtower" })).getByRole("button", { name: "启动 watchtower" }),
    );
    expect(actions[1].action).toBe("start");
  });

  it("opens on an app's containers when the App Center asks", async () => {
    serve();
    const handled = vi.fn();
    render(<DockerPanel intent={{ project: "a-nas-immich" }} onIntentHandled={handled} />);

    expect(await screen.findByRole("heading", { name: "Immich" })).toBeTruthy();
    expect(screen.getAllByRole("article")).toHaveLength(2);
    expect(screen.getByRole("link", { name: /打开 Immich/ }).getAttribute("href")).toMatch(/:2283\/$/);
    expect(handled).toHaveBeenCalledOnce();
  });

  it("shows which containers use each image and finds images by search", async () => {
    serve();
    const user = userEvent.setup();
    render(<DockerPanel />);

    const nav = await screen.findByRole("navigation", { name: "Docker 导航" });
    await user.click(await within(nav).findByRole("button", { name: /^镜像/ }));
    const table = screen.getByRole("table", { name: "镜像列表" });
    expect(
      within(within(table).getByRole("row", { name: "ghcr.io/immich-app/immich-server:v2.7.2" })).getByRole("button", {
        name: "immich-server",
      }),
    ).toBeTruthy();
    expect(
      within(within(table).getByRole("row", { name: "ghcr.io/immich-app/immich-server:v2.6.0" })).getByText("未使用"),
    ).toBeTruthy();
    expect(screen.getByText("2 个 · 1 个未被容器使用")).toBeTruthy();

    await user.type(within(nav).getByRole("textbox", { name: "搜索容器或镜像" }), "v2.6");
    expect(screen.queryAllByRole("article")).toHaveLength(0);
    expect(within(screen.getByRole("table", { name: "镜像列表" })).getAllByRole("row")).toHaveLength(2);
  });

  // Moved from the desktop's tests, where Docker opened from its icon.
  it("manages containers: stops after confirming, starts, and reads and filters the logs", async () => {
    const standalone = containerSnapshot({
      dataSource: "simulated",
      containers: [
        container("jellyfin", {
          id: "a".repeat(64),
          image: "jellyfin/jellyfin:10.11",
          status: "Up 3 hours",
          createdAt: "2026-10-03T00:00:00Z",
          project: "media",
          ports: [{ hostIp: "0.0.0.0", hostPort: 8096, containerPort: 8096, protocol: "tcp" }],
          usage: { cpuPercent: 12.4, memoryBytes: 641728512, memoryLimitBytes: 8589934592 },
        }),
        container("homeassistant", {
          id: "b".repeat(64),
          image: "ghcr.io/home-assistant/home-assistant:stable",
          state: "exited",
          status: "Exited (0) 5 hours ago",
          createdAt: "2026-09-26T00:00:00Z",
        }),
      ],
      images: [
        {
          id: `sha256:${"c".repeat(64)}`,
          tags: ["jellyfin/jellyfin:10.11"],
          sizeBytes: 1243000000,
          createdAt: "2026-09-06T00:00:00Z",
        },
      ],
    });
    const actions = dockerActions();
    server.use(
      ...appsHandlers(() => []),
      ...dockerHandlers(standalone, {
        lines: [
          { stream: "stdout", time: "2026-10-06T00:00:01Z", text: "server ready" },
          { stream: "stderr", text: "warning: low disk" },
        ],
      }),
      actions.handler,
    );
    const user = userEvent.setup();
    render(<DockerPanel />);

    const jellyfin = await screen.findByRole("article", { name: "容器 jellyfin" });
    expect(within(jellyfin).getByText("运行中")).toBeTruthy();
    expect(within(jellyfin).getByText("已运行 3 小时")).toBeTruthy();
    expect(within(jellyfin).getByRole("link", { name: "打开 jellyfin 的端口 8096" }).getAttribute("href")).toMatch(
      /:8096\/$/,
    );
    expect(within(jellyfin).getByText("12.4%")).toBeTruthy();

    await user.click(within(jellyfin).getByRole("button", { name: "停止 jellyfin" }));
    expect(actions.sent).toHaveLength(0);
    await user.click(
      within(screen.getByRole("dialog", { name: "确认停止 jellyfin" })).getByRole("button", { name: "确认停止" }),
    );
    expect(actions.sent).toEqual([{ id: standalone.containers[0].id, action: "stop" }]);

    const stopped = screen.getByRole("article", { name: "容器 homeassistant" });
    await user.click(within(stopped).getByRole("button", { name: "启动 homeassistant" }));
    expect(actions.sent[1]).toEqual({ id: standalone.containers[1].id, action: "start" });

    await user.click(within(jellyfin).getByRole("button", { name: "查看 jellyfin 的日志" }));
    const log = await screen.findByRole("log", { name: "jellyfin 日志" });
    // Lines the container wrote to stderr stand out from its stdout.
    const color = (text: string) => getComputedStyle(within(log).getByText(text)).color;
    expect(color("warning: low disk")).not.toBe(color("server ready"));
    await user.type(screen.getByRole("textbox", { name: "筛选日志" }), "disk");
    expect(within(log).queryByText("server ready")).toBeNull();

    // Leaving the log view must not crash the window (it once did through scrollIntoView's Promise).
    const nav = screen.getByRole("navigation", { name: "Docker 导航" });
    await user.click(within(nav).getByRole("button", { name: /镜像/ }));
    expect(within(screen.getByRole("table", { name: "镜像列表" })).getByText("jellyfin/jellyfin")).toBeTruthy();
  });

  it("lets a read slower than its interval finish instead of starting over", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let answer: () => void = () => undefined;
      const slow = new Promise<void>((resolve) => {
        answer = resolve;
      });
      let lists = 0;
      let logs = 0;
      server.use(
        ...appsHandlers(() => []),
        http.get("/api/v1/containers", async ({ response }) => {
          lists += 1;
          await slow;
          return response(200).json(snapshot);
        }),
        http.get("/api/v1/containers/{containerId}/logs", async ({ response }) => {
          logs += 1;
          await slow;
          return response(200).json({ lines: [{ stream: "stdout", time: "2026-10-06T00:00:00Z", text: "ready" }] });
        }),
      );
      render(<DockerPanel />);
      render(
        <ContainerLogs item={container("jellyfin")} readWindow={{ shown: true, canRead: () => !document.hidden }} />,
      );
      await vi.waitFor(() => expect([lists, logs]).toEqual([1, 1]));
      act(() => vi.advanceTimersByTime(3 * Math.max(logFollowInterval, containerPollInterval)));
      answer();
      expect(await screen.findByText("ready")).toBeTruthy();
      expect(await screen.findByRole("article", { name: "容器 watchtower" })).toBeTruthy();
      expect([lists, logs]).toEqual([1, 1]);
      // The next tick reads again.
      act(() => vi.advanceTimersByTime(logFollowInterval));
      await vi.waitFor(() => expect(logs).toBe(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the row of a line that is being read when older lines expire above it", async () => {
    let first = 0;
    server.use(
      http.get("/api/v1/containers/{containerId}/logs", ({ response }) => {
        first += 1;
        const lines = [first, first + 1, first + 2].map((second) => ({
          stream: "stdout" as const,
          time: `2026-10-06T00:00:0${second}Z`,
          text: `line ${second}`,
        }));
        return response(200).json({ lines });
      }),
    );
    render(<ContainerLogs item={container("jellyfin")} readWindow={{ shown: true, canRead: () => true }} />);
    const read = await screen.findByText("line 3");
    fireEvent.click(screen.getByRole("button", { name: "刷新日志" }));
    await screen.findByText("line 4");
    expect(screen.getByText("line 3")).toBe(read);
  });

  it("pauses both readers in a minimized frame and resumes once only when the page is also visible", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const pageHidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    try {
      let lists = 0;
      let logs = 0;
      let appReads = 0;
      server.use(
        ...appsHandlers(() => {
          appReads += 1;
          return [];
        }),
        http.get("/api/v1/containers", ({ response }) => {
          lists += 1;
          return response(200).json(snapshot);
        }),
        http.get("/api/v1/containers/{containerId}/logs", ({ response }) =>
          response(200).json({ lines: [{ stream: "stdout", text: `sample ${++logs}` }] }),
        ),
      );
      const { container: host } = render(
        <div data-window-id="docker" hidden>
          <DockerPanel />
        </div>,
      );
      const frame = host.firstElementChild!;
      await expect.poll(() => appReads).toBe(1);
      expect(lists).toBe(0);
      await act(async () => frame.removeAttribute("hidden"));
      const row = await screen.findByRole("article", { name: "容器 immich-server" });
      fireEvent.click(within(row).getByRole("button", { name: "查看 immich-server 的日志" }));
      await screen.findByText("sample 1");
      expect([lists, logs, appReads]).toEqual([1, 1, 1]);

      await act(async () => frame.setAttribute("hidden", ""));
      await act(async () => vi.advanceTimersByTime(30_000));
      expect([lists, logs]).toEqual([1, 1]);

      pageHidden.mockReturnValue(true);
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await act(async () => frame.removeAttribute("hidden"));
      await act(async () => vi.advanceTimersByTime(30_000));
      expect([lists, logs]).toEqual([1, 1]);

      pageHidden.mockReturnValue(false);
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await screen.findByText("sample 2");
      await expect.poll(() => [lists, logs, appReads]).toEqual([2, 2, 1]);
      await act(async () => vi.advanceTimersByTime(logFollowInterval - 1));
      expect([lists, logs]).toEqual([2, 2]);
      await act(async () => vi.advanceTimersByTime(1));
      await screen.findByText("sample 3");
      await act(async () => vi.advanceTimersByTime(containerPollInterval - logFollowInterval));
      await expect.poll(() => [lists, logs]).toEqual([3, 3]);
    } finally {
      pageHidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it("cancels held inventory and log reads on minimize without replacing retained data", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      let lists = 0;
      let logs = 0;
      let oldList: AbortSignal | undefined;
      let oldLog: AbortSignal | undefined;
      server.use(
        ...appsHandlers(() => []),
        http.get("/api/v1/containers", async ({ request, response }) => {
          if (++lists === 1) return response(200).json(snapshot);
          const older = lists === 2;
          if (older) {
            oldList = request.signal;
            await held;
          }
          return response(200).json({
            ...snapshot,
            containers: [{ ...snapshot.containers[0], name: older ? "retired" : "current" }],
          });
        }),
        http.get("/api/v1/containers/{containerId}/logs", async ({ request, response }) => {
          const attempt = ++logs;
          if (attempt === 2) {
            oldLog = request.signal;
            await held;
          }
          return response(200).json({ lines: [{ stream: "stdout", text: `line ${attempt}` }] });
        }),
      );
      const { container: host } = render(
        <div data-window-id="docker">
          <DockerPanel />
        </div>,
      );
      const frame = host.firstElementChild!;
      const row = await screen.findByRole("article", { name: "容器 immich-server" });
      fireEvent.click(within(row).getByRole("button", { name: "查看 immich-server 的日志" }));
      await screen.findByText("line 1");
      await act(async () => vi.advanceTimersByTime(containerPollInterval));
      await expect.poll(() => [!!oldList, !!oldLog]).toEqual([true, true]);

      await act(async () => frame.setAttribute("hidden", ""));
      await expect.poll(() => [oldList?.aborted, oldLog?.aborted]).toEqual([true, true]);
      expect(screen.getByText("line 1")).toBeInTheDocument();
      await act(async () => vi.advanceTimersByTime(30_000));
      expect([lists, logs]).toEqual([2, 2]);

      await act(async () => frame.removeAttribute("hidden"));
      expect(await screen.findByRole("heading", { name: "current" })).toBeInTheDocument();
      expect(await screen.findByText("line 3")).toBeInTheDocument();
      await act(async () => release());
      expect(screen.getByRole("heading", { name: "current" })).toBeInTheDocument();
      expect(screen.getByText("line 3")).toBeInTheDocument();
      expect(screen.queryByText("line 2")).not.toBeInTheDocument();
      expect([lists, logs]).toEqual([3, 3]);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it("finishes an interrupted tail selection on restore but leaves settled, paused logs untouched", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      let lists = 0;
      const logTails: string[] = [];
      let stoppedRead: AbortSignal | undefined;
      server.use(
        ...appsHandlers(() => []),
        http.get("/api/v1/containers", ({ response }) => {
          lists += 1;
          return response(200).json(snapshot);
        }),
        http.get("/api/v1/containers/{containerId}/logs", async ({ request, response }) => {
          const tail = new URL(request.url).searchParams.get("tail") ?? "";
          const attempt = logTails.push(tail);
          if (attempt === 2) {
            stoppedRead = request.signal;
            await held;
          }
          return response(200).json({ lines: [{ stream: "stdout", text: `seen ${attempt}` }] });
        }),
      );
      const { container: host } = render(
        <div data-window-id="docker">
          <DockerPanel />
        </div>,
      );
      const frame = host.firstElementChild!;
      const row = await screen.findByRole("article", { name: "容器 immich-server" });
      fireEvent.click(within(row).getByRole("button", { name: "查看 immich-server 的日志" }));
      await screen.findByText("seen 1");
      const follow = screen.getByRole("button", { name: "自动刷新" });
      fireEvent.click(follow);
      const filter = screen.getByRole("textbox", { name: "筛选日志" });
      fireEvent.change(filter, { target: { value: "seen" } });
      const tail = screen.getByRole("combobox", { name: "读取行数" });
      fireEvent.change(tail, { target: { value: "500" } });
      await expect.poll(() => stoppedRead).toBeDefined();
      await act(async () => frame.setAttribute("hidden", ""));
      await expect.poll(() => stoppedRead?.aborted).toBe(true);

      await act(async () => frame.removeAttribute("hidden"));
      const log = screen.getByRole("log", { name: "immich-server 日志" });
      await waitFor(() => expect(log).toHaveTextContent("seen 3"));
      await act(async () => release());
      expect(filter).toHaveValue("seen");
      expect(tail).toHaveValue("500");
      expect(follow).toHaveAttribute("aria-pressed", "false");
      expect(logTails).toEqual(["200", "500", "500"]);

      await act(async () => frame.setAttribute("hidden", ""));
      await act(async () => vi.advanceTimersByTime(30_000));
      await act(async () => frame.removeAttribute("hidden"));
      await expect.poll(() => lists).toBe(3);
      expect(log).toHaveTextContent("seen 3");
      expect(logTails).toEqual(["200", "500", "500"]);
      const refresh = screen.getByRole("button", { name: "刷新日志" });
      expect(refresh).toBeEnabled();
      fireEvent.click(refresh);
      await waitFor(() => expect(log).toHaveTextContent("seen 4"));
      expect(logTails).toEqual(["200", "500", "500", "500"]);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it("keeps the error page, not the spinner, while a first read is tried again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const second = deferred();
    let reads = 0;
    server.use(
      ...appsHandlers(() => []),
      http.get("/api/v1/containers", async ({ response }) => {
        reads += 1;
        if (reads === 2) await second.promise;
        if (reads > 2) return response(200).json(snapshot);
        return response(503).json(apiError("containers_unavailable", "down"));
      }),
    );
    try {
      render(<DockerPanel />);
      expect(await screen.findByText("无法连接 Docker 引擎")).toBeVisible();
      await act(async () => vi.advanceTimersByTime(containerPollInterval));
      await vi.waitFor(() => expect(reads).toBe(2));
      // The query tells React of the new read on a timer.
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(screen.getByText("无法连接 Docker 引擎")).toBeVisible();
      expect(screen.queryByText(/正在连接 Docker/)).toBeNull();
      await act(async () => second.resolve());
      expect(screen.getByText("无法连接 Docker 引擎")).toBeVisible();
      await act(async () => vi.advanceTimersByTime(containerPollInterval));
      expect(await screen.findByRole("article", { name: "容器 watchtower" })).toBeVisible();
      expect(screen.queryByText("无法连接 Docker 引擎")).toBeNull();
    } finally {
      second.resolve();
      vi.useRealTimers();
    }
  });

  it("reads containers while the browser says it is offline", async () => {
    serve();
    onlineManager.setOnline(false);
    try {
      render(<DockerPanel />);
      expect(await screen.findByRole("article", { name: "容器 watchtower" })).toBeVisible();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("explains when Docker is not enabled", async () => {
    server.use(
      ...appsHandlers(() => []),
      http.get("/api/v1/containers", ({ response }) => response(503).json(apiError("containers_disabled", "disabled"))),
    );
    render(<DockerPanel />);
    expect(await screen.findByText("Docker 未启用")).toBeTruthy();
  });
});

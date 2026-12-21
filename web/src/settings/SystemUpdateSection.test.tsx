import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setSession } from "../api/client";
import { reloadSystemUpdate, resetSystemUpdate } from "../systemupdate/status";
import { session } from "../test/fixtures";
import {
  currentVersion,
  nextVersion,
  type SystemUpdateOptions,
  systemUpdateHandlers,
  systemUpdateStatus,
} from "../test/handlers/systemupdate";
import { apiError, http, server } from "../test/server";
import { fixToday } from "../test/today";
import { SystemUpdateSection } from "./SystemUpdateSection";

fixToday();

const current = "1.0.1-rc.6 开发版 83bb9db1";
const next = "1.0.1-rc.6 开发版 4e842653";

function serve(options: SystemUpdateOptions = {}) {
  const update = systemUpdateHandlers(options);
  server.use(...update.handlers);
  return update.sent;
}

const renderPage = () => render(<SystemUpdateSection onOpenLogs={() => undefined} />);

describe("Settings → 系统更新", () => {
  beforeEach(() => setSession(session()));
  afterEach(() => {
    setSession();
    resetSystemUpdate();
  });

  it("installs a version that is ready once the administrator confirms", async () => {
    const sent = serve({ status: systemUpdateStatus({ phase: "ready", candidate: nextVersion, downloadBytes: 0 }) });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByRole("heading", { name: `${next} 可以安装` })).toBeTruthy();
    const versions = screen.getByRole("region", { name: "版本" });
    expect(within(versions).getByText("83bb9db1")).toBeTruthy();
    expect(within(versions).getByText("4e842653")).toBeTruthy();
    expect(within(versions).getByText("正式版与开发版")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "安装" }));
    const dialog = screen.getByRole("dialog", { name: `安装 A-NAS ${next}？` });
    expect(within(dialog).getByText(/服务会重启/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "安装" }));

    expect(await screen.findByRole("heading", { name: "已是最新版本" })).toBeTruthy();
    expect(sent.actions).toEqual(["install"]);
    expect(screen.getByText(`从 ${current} 更新到 ${next}`)).toBeTruthy();
    // The page's code is the version before's: it offers to load the new one.
    expect(screen.getByRole("button", { name: "刷新页面" })).toBeTruthy();
    expect(screen.getByRole("button", { name: `回到上一版本 ${current}` })).toBeTruthy();
  });

  it("keeps an acknowledged installation when an older settings reply arrives", async () => {
    const ready = systemUpdateStatus({ phase: "ready", candidate: nextVersion });
    const installing = { ...ready, phase: "installing" as const, running: true, target: nextVersion };
    let live = ready;
    let releaseSettings = () => {};
    const delayed = new Promise<void>((resolve) => {
      releaseSettings = resolve;
    });
    let reads = 0;
    server.use(
      http.get("/api/v1/system/update", ({ response }) => {
        reads++;
        return response(200).json(live);
      }),
      http.put("/api/v1/system/update/settings", async ({ request, response }) => {
        const settings = await request.json();
        await delayed;
        return response(200).json({ ...ready, settings });
      }),
      http.post("/api/v1/system/update/actions", ({ response }) => {
        live = installing;
        return response(202).json(installing);
      }),
    );
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("heading", { name: `${next} 可以安装` });
    const toggle = screen.getByRole("switch", { name: "自动下载新版本" });
    try {
      await user.click(toggle);
      await user.click(screen.getByRole("button", { name: "安装" }));
      const dialog = screen.getByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name: "安装" }));
      expect(await screen.findByRole("heading", { name: `正在安装 ${next}` })).toBeVisible();
    } finally {
      releaseSettings();
    }
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(screen.getByRole("heading", { name: `正在安装 ${next}` })).toBeVisible();
    await waitFor(() => expect(reads).toBeGreaterThan(1));
  });

  it("withdraws an open install confirmation when the current status cannot be read", async () => {
    const sent = serve({ status: systemUpdateStatus({ phase: "ready", candidate: nextVersion }) });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "安装" }));
    expect(screen.getByRole("dialog")).toBeVisible();
    server.use(http.get("/api/v1/system/update", ({ response }) => response(503).json(apiError("update_unavailable"))));
    act(reloadSystemUpdate);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: "安装" })).toBeNull();
    server.use(http.get("/api/v1/system/update", ({ response }) => response(200).json(systemUpdateStatus())));
    await user.click(screen.getByRole("button", { name: "重新读取状态" }));
    expect(await screen.findByRole("heading", { name: "已是最新版本" })).toBeVisible();
    expect(sent.actions).toEqual([]);
  });

  it("requires a new install confirmation when the candidate changes", async () => {
    const sent = serve({ status: systemUpdateStatus({ phase: "ready", candidate: nextVersion }) });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "安装" }));
    expect(screen.getByRole("dialog", { name: `安装 A-NAS ${next}？` })).toBeVisible();
    server.use(
      http.get("/api/v1/system/update", ({ response }) =>
        response(200).json(systemUpdateStatus({ phase: "ready", candidate: "2.0.0" })),
      ),
    );
    act(reloadSystemUpdate);
    await screen.findByRole("heading", { name: "2.0.0 可以安装" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent.actions).toEqual([]);
    await user.click(screen.getByRole("button", { name: "安装" }));
    expect(screen.getByRole("dialog", { name: "安装 A-NAS 2.0.0？" })).toBeVisible();
  });

  it("shows the incomplete apt size warning without disabling install", async () => {
    const sent = serve({
      status: systemUpdateStatus({
        phase: "ready",
        candidate: nextVersion,
        downloadBytes: 0,
        spaceEstimateIncomplete: true,
      }),
    });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText(/软件包未提供安装大小/)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "安装" }));
    const dialog = screen.getByRole("dialog", { name: `安装 A-NAS ${next}？` });
    await user.click(within(dialog).getByRole("button", { name: "安装" }));
    expect(await screen.findByRole("heading", { name: "已是最新版本" })).toBeTruthy();
    expect(sent.actions).toEqual(["install"]);
    expect(screen.queryByText(/软件包未提供安装大小/)).toBeNull();
  });

  it("goes back to the version before once the administrator confirms", async () => {
    const sent = serve({ status: systemUpdateStatus({ current: nextVersion, previous: currentVersion }) });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: `回到上一版本 ${current}` }));
    const dialog = screen.getByRole("dialog", { name: `回到 A-NAS ${current}？` });
    expect(within(dialog).getByText(new RegExp(`不会再自动安装 ${next}`))).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "回到这个版本" }));
    expect(await screen.findByText(`从 ${next} 回到 ${current}`)).toBeTruthy();
    expect(sent.actions).toEqual(["revert"]);
    expect(screen.queryByRole("button", { name: /回到上一版本/ })).toBeNull();
  });

  it("holds the install while storage or an app is busy", async () => {
    serve({ status: systemUpdateStatus({ phase: "ready", candidate: nextVersion, waiting: ["apps"] }) });
    renderPage();
    expect(await screen.findByText("有应用正在安装或卸载，结束后可以安装")).toBeTruthy();
    expect(screen.getByRole("button", { name: "安装" })).toBeDisabled();
  });

  it("waits through the services' restart during an install and shows how it ended", async () => {
    serve({
      status: systemUpdateStatus({
        phase: "installing",
        running: true,
        candidate: nextVersion,
        target: nextVersion,
        startedAt: new Date().toISOString(),
      }),
    });
    renderPage();
    expect(await screen.findByRole("heading", { name: `正在安装 ${next}` })).toBeTruthy();
    expect(screen.getByText("安装时服务会重启，恢复后自动刷新")).toBeTruthy();

    // The Product Service restarts: reads fail, the page keeps the install.
    server.use(http.untyped.get("/api/v1/system/update", () => HttpResponse.error()));
    act(() => reloadSystemUpdate());
    expect(await screen.findByText("服务正在重启，恢复后自动刷新")).toBeTruthy();
    expect(screen.getByRole("heading", { name: `正在安装 ${next}` })).toBeTruthy();

    server.use(
      http.get("/api/v1/system/update", ({ response }) =>
        response(200).json(systemUpdateStatus({ current: nextVersion, previous: currentVersion })),
      ),
    );
    act(() => reloadSystemUpdate());
    expect(await screen.findByRole("heading", { name: "已是最新版本" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "刷新页面" })).toBeTruthy();
  });

  it("shows the download as it goes", async () => {
    serve({
      status: systemUpdateStatus({
        phase: "downloading",
        running: true,
        candidate: nextVersion,
        downloadBytes: 400 * 1024 ** 2,
        downloadedBytes: 100 * 1024 ** 2,
      }),
    });
    renderPage();
    expect(await screen.findByRole("heading", { name: `正在下载 ${next}` })).toBeTruthy();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
    expect(screen.queryByRole("button", { name: "下载" })).toBeNull();
  });

  it("says an install did not pass its check, went back, and what the check said", async () => {
    const problem = { code: "check" as const, detail: "FAIL anas-api.service is failed" };
    serve({
      status: systemUpdateStatus({
        phase: "rolled-back",
        problem,
        records: [
          // A check that failed since leaves the rollback on the page.
          {
            at: new Date().toISOString(),
            kind: "check-failed",
            by: "automatic",
            problem: { code: "unreachable" },
          },
          // A later manual revert can fail without changing the installed version.
          {
            at: new Date().toISOString(),
            kind: "failed",
            version: "1.0.1~rc.6+dev20261111.78+g0123456789ab",
            from: currentVersion,
            by: "owner",
            problem: { code: "install", detail: "apt could not acquire its lock" },
          },
          {
            at: new Date().toISOString(),
            kind: "rolled-back",
            version: nextVersion,
            from: currentVersion,
            by: "automatic",
            problem,
          },
        ],
      }),
    });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByRole("heading", { name: `${next} 安装后检查没有通过，已回到 ${current}` })).toBeTruthy();
    expect(screen.getByText(/自动 · 安装后的检查没有通过/)).toBeTruthy();
    await user.click(screen.getByText("详细信息"));
    expect(screen.getByText("FAIL anas-api.service is failed")).toBeVisible();
    expect(screen.getByRole("button", { name: "检查更新" })).toBeEnabled();

    server.use(http.get("/api/v1/system/update", ({ response }) => response(503).json(apiError("update_unavailable"))));
    act(() => reloadSystemUpdate());
    expect(await screen.findByText("上次读取的已安装版本")).toBeVisible();
    expect(screen.getByRole("heading", { name: `${next} 安装后检查没有通过，已回到 ${current}` })).toBeVisible();
    expect(screen.getByText("FAIL anas-api.service is failed")).toBeVisible();
  });

  it("names the version the device goes back to, not the one that failed", async () => {
    // After a failed check the target is still the version that failed.
    serve({
      status: systemUpdateStatus({
        phase: "rolling-back",
        target: nextVersion,
        problem: { code: "check", detail: "FAIL anas-api.service is failed" },
      }),
    });
    renderPage();
    expect(await screen.findByRole("heading", { name: `正在回到 ${current}` })).toBeTruthy();
  });

  it("names the version an administrator goes back to", async () => {
    serve({ status: systemUpdateStatus({ phase: "rolling-back", target: nextVersion }) });
    renderPage();
    expect(await screen.findByRole("heading", { name: `正在回到 ${next}` })).toBeTruthy();
  });

  it("sends a check request from the failed rollback card", async () => {
    const sent = serve({
      status: systemUpdateStatus({
        phase: "rolled-back",
        problem: { code: "rollback", detail: "FAIL anas-api.service is failed" },
      }),
    });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByRole("heading", { name: "回到原版本时出错" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "检查更新" }));
    await waitFor(() => expect(sent.actions).toContain("check"));
  });

  it("says why a check failed and checks again", async () => {
    const sent = serve({
      status: systemUpdateStatus({
        phase: "check-failed",
        problem: { code: "unreachable", detail: "E: Failed to fetch" },
      }),
    });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByRole("heading", { name: "无法检查更新" })).toBeTruthy();
    expect(screen.getByText("连不上软件源")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(sent.actions).toEqual(["check"]));
  });

  it("shows the cause and initiator of a failed candidate lookup", async () => {
    const problem = { code: "candidate" as const };
    serve({
      status: systemUpdateStatus({
        phase: "check-failed",
        problem,
        records: [{ kind: "check-failed", by: "owner", at: new Date().toISOString(), problem }],
      }),
    });
    renderPage();
    expect(await screen.findByRole("heading", { name: "无法检查更新" })).toBeTruthy();
    expect(screen.getByText("无法读取候选版本")).toBeTruthy();
    expect(screen.getByText(/由 owner 发起 · 无法读取候选版本/)).toBeTruthy();
  });

  it("checks on opening when the last check is an hour old", async () => {
    const sent = serve({
      status: systemUpdateStatus({ checkedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }),
    });
    renderPage();
    expect(await screen.findByRole("heading", { name: "已是最新版本" })).toBeTruthy();
    await waitFor(() => expect(sent.actions).toEqual(["check"]));
  });

  it("shows why the service refused", async () => {
    serve({ status: systemUpdateStatus({ phase: "ready", candidate: nextVersion }), refuse: "update_busy" });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "安装" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "安装" }));
    expect(await screen.findByText("更新正在进行，请等它结束")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("installs a new base on a device that runs the image, then restarts into it once confirmed", async () => {
    const sent = serve({
      status: systemUpdateStatus({
        phase: "ready",
        candidate: nextVersion,
        suites: [],
        image: { base: "1001", restart: true },
      }),
    });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByRole("heading", { name: `${next} 可以安装` })).toBeTruthy();
    expect(screen.getByText("安装后需要重启设备")).toBeTruthy();
    const versions = screen.getByRole("region", { name: "版本" });
    expect(within(versions).getByText("1001")).toBeTruthy();
    expect(within(versions).queryByText("更新渠道")).toBeNull();

    await user.click(screen.getByRole("button", { name: "安装" }));
    const dialog = screen.getByRole("dialog", { name: `安装 A-NAS ${next}？` });
    expect(within(dialog).getByText(/写入备用分区/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "安装" }));

    expect(await screen.findByRole("heading", { name: `${next} 已装好，重启后生效` })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "立即重启" }));
    const restart = screen.getByRole("dialog", { name: "重启设备？" });
    expect(within(restart).getByText(/开机检查没有通过时，会自动回到/)).toBeTruthy();
    await user.click(within(restart).getByRole("button", { name: "重启" }));

    expect(await screen.findByRole("heading", { name: "已是最新版本" })).toBeTruthy();
    expect(sent.actions).toEqual(["install", "restart"]);
  });

  it("says a new base did not pass its boot check and the device went back", async () => {
    serve({
      status: systemUpdateStatus({
        phase: "rolled-back",
        suites: [],
        image: { base: "1001", restart: false },
        problem: { code: "boot", detail: "the base 1002 did not pass its boot check" },
        records: [
          {
            at: "2026-11-17T03:10:00Z",
            kind: "rolled-back",
            version: nextVersion,
            from: currentVersion,
            by: "automatic",
            problem: { code: "boot" },
          },
        ],
      }),
    });
    renderPage();
    expect(
      await screen.findByRole("heading", { name: `${next} 重启后没有通过开机检查，已回到 ${current}` }),
    ).toBeTruthy();
    expect(screen.getByText(`${next} 重启后没有通过开机检查，已回到 ${current}`, { selector: "span" })).toBeTruthy();
  });

  it.each([undefined, currentVersion])(
    "waits for a checked status when the initial current version is %s",
    async (installed) => {
      const initial = systemUpdateStatus({
        current: installed,
        checkedAt: undefined,
        installedAt: undefined,
        suites: [],
      });
      const requests: string[] = [];
      server.use(
        http.get("/api/v1/system/update", ({ response }) => response(200).json(initial)),
        http.post("/api/v1/system/update/actions", async ({ request, response }) => {
          requests.push((await request.json()).action);
          // The service only queued the check; it has not read the source yet.
          return response(202).json({ ...initial, running: true });
        }),
      );
      renderPage();

      expect(await screen.findByRole("button", { name: "正在检查" })).toBeDisabled();
      expect(screen.getByRole("heading", { name: "尚未确认是否有更新" })).toBeVisible();
      expect(screen.queryByRole("heading", { name: "已是最新版本" })).toBeNull();
      const versions = within(screen.getByRole("region", { name: "版本" }));
      expect(versions.getByText("当前版本")).toBeVisible();
      expect(versions.getByText(installed ? "83bb9db1" : "—")).toBeVisible();
      expect(requests).toEqual(["check"]);

      server.use(http.get("/api/v1/system/update", ({ response }) => response(200).json(systemUpdateStatus())));
      act(() => reloadSystemUpdate());
      expect(await screen.findByRole("heading", { name: "已是最新版本" })).toBeVisible();
      expect(requests).toEqual(["check"]);
    },
  );

  it("keeps a ready version offered when an older status omits the last check time", async () => {
    const sent = serve({
      status: systemUpdateStatus({ phase: "ready", candidate: nextVersion, checkedAt: undefined }),
      refuse: "update_busy",
    });
    renderPage();
    expect(await screen.findByRole("heading", { name: `${next} 可以安装` })).toBeVisible();
    expect(screen.getByRole("button", { name: "安装" })).toBeEnabled();
    await waitFor(() => expect(sent.actions).toEqual(["check"]));
  });

  it.each([
    { phase: "up-to-date" as const, title: "已是最新版本", action: "检查更新" },
    { phase: "available" as const, title: `有新版本 ${next}`, action: "下载" },
    { phase: "ready" as const, title: `${next} 可以安装`, action: "安装" },
  ])("labels the last idle result as unconfirmed after a current 503 ($phase)", async ({ phase, title, action }) => {
    const hasCandidate = phase !== "up-to-date";
    let status = systemUpdateStatus({ phase, candidate: hasCandidate ? nextVersion : undefined });
    const sent = serve({ status });
    let reads = 0;
    let offline = false;
    server.use(
      http.get("/api/v1/system/update", ({ response }) => {
        reads++;
        return offline ? response(503).json(apiError("update_unavailable")) : response(200).json(status);
      }),
    );
    renderPage();
    expect(await screen.findByRole("heading", { name: title })).toBeVisible();
    expect(screen.getByRole("button", { name: action })).toBeEnabled();

    // A known running version newer than the loaded page triggers the reload banner.
    if (!hasCandidate) {
      status = systemUpdateStatus({ current: nextVersion });
      act(() => reloadSystemUpdate());
      expect(await screen.findByRole("button", { name: "刷新页面" })).toBeVisible();
    }

    offline = true;
    act(() => reloadSystemUpdate());
    expect(await screen.findByRole("heading", { name: "无法读取更新状态" })).toBeVisible();
    expect(screen.getByText("更新服务暂时不可用，请稍后重试")).toBeVisible();
    expect(screen.queryByRole("heading", { name: title })).toBeNull();
    expect(screen.queryByRole("button", { name: "刷新页面" })).toBeNull();

    const versions = within(screen.getByRole("region", { name: "版本" }));
    expect(versions.getByText("上次读取的已安装版本")).toBeVisible();
    expect(versions.getByText(hasCandidate ? "83bb9db1" : "4e842653")).toBeVisible();
    if (hasCandidate) {
      expect(versions.getByText("上次读取的新版本")).toBeVisible();
      expect(versions.getByText("4e842653")).toBeVisible();
    }
    expect(screen.getByRole("button", { name: "重新读取状态" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: action })).toBeNull();
    expect(reads).toBe(hasCandidate ? 2 : 3);
    expect(sent.actions).toEqual([]);

    offline = false;
    act(() => reloadSystemUpdate());
    expect(await screen.findByRole("heading", { name: title })).toBeVisible();
    expect(versions.getByText("当前版本")).toBeVisible();
    if (hasCandidate) expect(versions.getByText("新版本")).toBeVisible();
    else expect(screen.getByRole("button", { name: "刷新页面" })).toBeVisible();
    expect(reads).toBe(hasCandidate ? 3 : 4);
    expect(sent.actions).toEqual([]);
  });

  it.each([
    { phase: "up-to-date" as const, title: "已是最新版本", pending: "正在检查" },
    { phase: "available" as const, title: `有新版本 ${next}`, pending: "下载" },
    { phase: "ready" as const, title: `${next} 可以安装`, pending: "安装" },
  ])("shows a failed read while an acknowledged check still carries the old $phase result", async (scenario) => {
    const { phase, title, pending } = scenario;
    const initial = systemUpdateStatus({
      phase,
      candidate: phase === "up-to-date" ? undefined : nextVersion,
      checkedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    });
    const requests: string[] = [];
    let reads = 0;
    server.use(
      http.get("/api/v1/system/update", ({ response }) => {
        reads++;
        if (reads === 1) return response(200).json(initial);
        if (reads === 2) return response(503).json(apiError("update_unavailable"));
        return response(200).json(systemUpdateStatus({ phase: "ready", candidate: nextVersion }));
      }),
      http.post("/api/v1/system/update/actions", async ({ request, response }) => {
        requests.push((await request.json()).action);
        // A queued check is running but can still report the previous phase and version.
        return response(202).json({ ...initial, running: true });
      }),
    );
    renderPage();
    const card = within(await screen.findByRole("region", { name: "更新状态" }));
    await waitFor(() => expect(card.getByRole("button", { name: pending })).toBeDisabled());
    expect(card.getByRole("heading", { name: title })).toBeVisible();

    act(() => reloadSystemUpdate());
    expect(await card.findByRole("heading", { name: "无法读取更新状态" })).toBeVisible();
    expect(card.queryByRole("heading", { name: title })).toBeNull();
    expect(card.queryByText(/正在重启/)).toBeNull();
    expect(card.getByRole("button", { name: pending })).toBeDisabled();

    act(() => reloadSystemUpdate());
    expect(await card.findByRole("heading", { name: `${next} 可以安装` })).toBeVisible();
    expect(card.getByRole("button", { name: "安装" })).toBeEnabled();
    expect(reads).toBe(3);
    expect(requests).toEqual(["check"]);
  });

  it("saves the automatic download, the automatic install and its window", async () => {
    const sent = serve();
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("switch", { name: "自动下载新版本" }));
    await waitFor(() => expect(sent.settings.at(-1)?.autoDownload).toBe(false));
    expect(screen.queryByLabelText("安装时段开始")).toBeNull();
    await user.click(screen.getByRole("switch", { name: "自动安装" }));
    const start = await screen.findByLabelText("安装时段开始");
    expect(sent.settings.at(-1)).toEqual({
      autoDownload: false,
      autoInstall: true,
      windowStart: "03:00",
      windowEnd: "05:00",
    });

    // The same time twice is no window: nothing is saved.
    fireEvent.change(start, { target: { value: "05:00" } });
    fireEvent.blur(start);
    expect(screen.getByText("开始与结束要是两个不同的时间")).toBeTruthy();
    expect(sent.settings).toHaveLength(2);

    fireEvent.change(start, { target: { value: "23:30" } });
    fireEvent.blur(start);
    await waitFor(() => expect(sent.settings.at(-1)?.windowStart).toBe("23:30"));
    expect(sent.settings).toHaveLength(3);
  });
});

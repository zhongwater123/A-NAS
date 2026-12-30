import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setSession } from "../api/client";
import type { SystemUpdateStatus } from "../api.generated";
import { reloadSystemUpdate, resetSystemUpdate } from "../systemupdate/status";
import { deferred } from "../test/deferred";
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
beforeEach(() => setSession(session()));
afterEach(() => {
  setSession();
  resetSystemUpdate();
});

const current = "1.0.1-rc.6 开发版 83bb9db1";
const next = "1.0.1-rc.6 开发版 4e842653";
const ready = { phase: "ready" as const, candidate: nextVersion };

function open(status: Partial<SystemUpdateStatus> = {}, options: Omit<SystemUpdateOptions, "status"> = {}) {
  const update = systemUpdateHandlers({ status: systemUpdateStatus(status), ...options });
  server.use(...update.handlers);
  render(<SystemUpdateSection onOpenLogs={() => undefined} />);
  return update.sent;
}
// read answers the next reads with status, or, without one, with a failure.
function read(status?: Partial<SystemUpdateStatus>) {
  server.use(
    http.get("/api/v1/system/update", ({ response }) =>
      status
        ? response(200).json(systemUpdateStatus(status))
        : response(503).json(apiError("update_unavailable", "unavailable")),
    ),
  );
  act(reloadSystemUpdate);
}
const press = async (name: string) => userEvent.click(await screen.findByRole("button", { name }));
const confirm = async (title: string, warning: string | RegExp, button: string) => {
  const dialog = screen.getByRole("dialog", { name: title });
  expect(within(dialog).getByText(warning)).toBeVisible();
  await userEvent.click(within(dialog).getByRole("button", { name: button }));
};
const heading = (name: string) => screen.findByRole("heading", { name });
const versions = () => within(screen.getByRole("region", { name: "版本" }));

describe("installing", () => {
  it("installs a version that is ready once the administrator confirms", async () => {
    const sent = open(ready);
    expect(await heading(`${next} 可以安装`)).toBeVisible();
    expect(versions().getByText("83bb9db1")).toBeVisible();
    expect(versions().getByText("4e842653")).toBeVisible();
    expect(versions().getByText("正式版与开发版")).toBeVisible();
    await press("安装");
    expect(sent.actions).toEqual([]);
    await confirm(`安装 A-NAS ${next}？`, /服务会重启/, "安装");

    expect(await heading("已是最新版本")).toBeVisible();
    expect(sent.actions).toEqual(["install"]);
    expect(screen.getByText(`从 ${current} 更新到 ${next}`)).toBeVisible();
    // The page's code is the version before's: it offers to load the new one.
    expect(screen.getByRole("button", { name: "刷新页面" })).toBeVisible();
    expect(screen.getByRole("button", { name: `回到上一版本 ${current}` })).toBeEnabled();
  });

  it("goes back to the version before once the administrator confirms", async () => {
    const sent = open({ current: nextVersion, previous: currentVersion });
    await press(`回到上一版本 ${current}`);
    await confirm(`回到 A-NAS ${current}？`, new RegExp(`不会再自动安装 ${next}`), "回到这个版本");
    expect(await screen.findByText(`从 ${next} 回到 ${current}`)).toBeVisible();
    expect(sent.actions).toEqual(["revert"]);
    expect(screen.queryByRole("button", { name: /回到上一版本/ })).toBeNull();
  });

  it("installs a new base on a device that runs the image, then restarts into it once confirmed", async () => {
    const sent = open({ ...ready, suites: [], image: { base: "1001", restart: true } });
    expect(await screen.findByText("安装后需要重启设备")).toBeVisible();
    expect(versions().getByText("1001")).toBeVisible();
    expect(versions().queryByText("更新渠道")).toBeNull();
    await press("安装");
    await confirm(`安装 A-NAS ${next}？`, /写入备用分区/, "安装");
    expect(await heading(`${next} 已装好，重启后生效`)).toBeVisible();
    await press("立即重启");
    await confirm("重启设备？", /开机检查没有通过时，会自动回到/, "重启");
    expect(await heading("已是最新版本")).toBeVisible();
    expect(sent.actions).toEqual(["install", "restart"]);
  });

  it("shows why the service refused", async () => {
    open(ready, { refuse: "update_busy" });
    await press("安装");
    await confirm(`安装 A-NAS ${next}？`, /服务会重启/, "安装");
    expect(await screen.findByText("更新正在进行，请等它结束")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("goes on showing the install when an older answer to a changed setting arrives", async () => {
    open(ready);
    const held = deferred();
    const before = systemUpdateStatus(ready);
    server.use(
      http.put("/api/v1/system/update/settings", async ({ response }) => {
        await held.promise;
        return response(200).json(before);
      }),
      http.post("/api/v1/system/update/actions", ({ response }) =>
        response(202).json({ ...before, phase: "installing", running: true, target: nextVersion }),
      ),
    );
    const setting = await screen.findByRole("switch", { name: "自动下载新版本" });
    await userEvent.click(setting);
    await press("安装");
    await confirm(`安装 A-NAS ${next}？`, /服务会重启/, "安装");
    expect(await heading(`正在安装 ${next}`)).toBeVisible();
    // The restart leaves the page without another answer.
    server.use(http.untyped.get("/api/v1/system/update", () => HttpResponse.error()));
    held.resolve();
    await waitFor(() => expect(setting).toBeEnabled());
    expect(await heading(`正在安装 ${next}`)).toBeVisible();
  });

  it("holds the install while an app is busy", async () => {
    open({ ...ready, waiting: ["apps"] });
    expect(await screen.findByText("有应用正在安装或卸载，结束后可以安装")).toBeVisible();
    expect(screen.getByRole("button", { name: "安装" })).toBeDisabled();
  });

  it.each([
    { case: "another version is found", status: { ...ready, candidate: "2.0.0" }, shows: "2.0.0 可以安装" },
    { case: "the status cannot be read", status: undefined, shows: "无法读取更新状态" },
  ])("withdraws an open confirmation when $case", async ({ status, shows }) => {
    const sent = open(ready);
    await press("安装");
    expect(screen.getByRole("dialog")).toBeVisible();
    read(status);
    expect(await heading(shows)).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent.actions).toEqual([]);
  });

  it("waits through the services' restart and shows how it ended", async () => {
    open({ phase: "installing", running: true, candidate: nextVersion, target: nextVersion });
    expect(await heading(`正在安装 ${next}`)).toBeVisible();
    expect(screen.getByText("安装时服务会重启，恢复后自动刷新")).toBeVisible();
    server.use(http.untyped.get("/api/v1/system/update", () => HttpResponse.error()));
    act(reloadSystemUpdate);
    expect(await screen.findByText("服务正在重启，恢复后自动刷新")).toBeVisible();
    expect(await heading(`正在安装 ${next}`)).toBeVisible();
    read({ current: nextVersion, previous: currentVersion });
    expect(await heading("已是最新版本")).toBeVisible();
    expect(screen.getByRole("button", { name: "刷新页面" })).toBeVisible();
  });
});

describe("checking", () => {
  it("checks on opening when the last check is an hour old", async () => {
    const sent = open({ checkedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() });
    await waitFor(() => expect(sent.actions).toEqual(["check"]));
  });

  it("says why a check failed and checks again, as it does when all is well", async () => {
    const sent = open({ phase: "check-failed", problem: { code: "unreachable", detail: "E: Failed to fetch" } });
    expect(await heading("无法检查更新")).toBeVisible();
    expect(screen.getByText("连不上软件源")).toBeVisible();
    await press("重试");
    await waitFor(() => expect(sent.actions).toEqual(["check"]));
    read({});
    await press("检查更新");
    await waitFor(() => expect(sent.actions).toEqual(["check", "check"]));
  });

  it("does not call a version the latest before the first check has ended", async () => {
    const unchecked = systemUpdateStatus({ checkedAt: undefined, suites: [] });
    open(unchecked);
    // The service only queued the check; it has not read the source yet.
    server.use(
      http.post("/api/v1/system/update/actions", ({ response }) => response(202).json({ ...unchecked, running: true })),
    );
    expect(await screen.findByRole("button", { name: "正在检查" })).toBeDisabled();
    expect(await heading("尚未确认是否有更新")).toBeVisible();
    read({});
    expect(await heading("已是最新版本")).toBeVisible();
  });

  it("offers to read again when the first read fails", async () => {
    server.use(http.get("/api/v1/system/update", ({ response }) => response(503).json(apiError("update_unavailable"))));
    render(<SystemUpdateSection onOpenLogs={() => undefined} />);
    expect(await screen.findByText("更新服务暂时不可用，请稍后重试")).toBeVisible();
    server.use(...systemUpdateHandlers().handlers);
    await press("重试");
    expect(await heading("已是最新版本")).toBeVisible();
  });

  it.each<{ last: string; status: Partial<SystemUpdateStatus> }>([
    { last: "已是最新版本", status: {} },
    { last: `有新版本 ${next}`, status: { phase: "available", candidate: nextVersion } },
    { last: `${next} 可以安装`, status: ready },
  ])("labels $last as unconfirmed while the status cannot be read", async ({ last, status }) => {
    const sent = open(status);
    await heading(last);
    const offered = screen.getAllByRole("button").map((button) => button.textContent);
    read();
    expect(await heading("无法读取更新状态")).toBeVisible();
    expect(screen.getByText("更新服务暂时不可用，请稍后重试")).toBeVisible();
    expect(versions().getByText("上次读取的已安装版本")).toBeVisible();
    if (status.candidate) expect(versions().getByText("上次读取的新版本")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^(检查更新|下载|安装)$/ })).toBeNull();
    server.use(...systemUpdateHandlers({ status: systemUpdateStatus(status) }).handlers);
    await press("重新读取状态");
    expect(await heading(last)).toBeVisible();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(offered);
    expect(screen.queryByText(/^上次读取/)).toBeNull();
    expect(sent.actions).toEqual([]);
  });
});

describe("what it says", () => {
  const check = { code: "check" as const, detail: "FAIL anas-api.service is failed" };
  const at = new Date(2026, 9, 12, 3, 10).toISOString();
  const wentBack = { at, kind: "rolled-back" as const, version: nextVersion, from: currentVersion, by: "automatic" };

  // offers is the only thing its card offers to do.
  it.each<{ title: string; also?: string[]; offers?: string; status: Partial<SystemUpdateStatus> }>([
    {
      title: `有新版本 ${next}`,
      also: ["需要下载 400 MiB"],
      offers: "下载",
      status: { phase: "available", downloadBytes: 400 << 20 },
    },
    {
      title: `${next} 可以安装`,
      offers: "安装",
      also: ["将在 03:00–05:00 之间自动安装", "部分软件包未提供安装大小，无法完整估算所需空间。"],
      status: {
        phase: "ready",
        spaceEstimateIncomplete: true,
        settings: { autoDownload: true, autoInstall: true, windowStart: "03:00", windowEnd: "05:00" },
      },
    },
    // After a failed check the target is still the version that failed.
    { title: `正在回到 ${current}`, status: { phase: "rolling-back", target: nextVersion, problem: check } },
    // An administrator goes back to the target.
    { title: `正在回到 ${next}`, status: { phase: "rolling-back", target: nextVersion } },
    {
      title: `${next} 安装后检查没有通过，已回到 ${current}`,
      offers: "检查更新",
      also: ["FAIL anas-api.service is failed", "今天 03:10 · 自动 · 安装后的检查没有通过", "检查更新失败"],
      status: {
        phase: "rolled-back",
        problem: check,
        // What failed since leaves the rollback on the page.
        records: [
          { at, kind: "check-failed", by: "automatic", problem: { code: "unreachable" } },
          { at, kind: "failed", version: "1.0.0", from: currentVersion, by: "owner", problem: { code: "install" } },
          { ...wentBack, problem: check },
        ],
      },
    },
    {
      title: `${next} 重启后没有通过开机检查，已回到 ${current}`,
      offers: "检查更新",
      status: {
        phase: "rolled-back",
        image: { base: "1001", restart: false },
        problem: { code: "boot" },
        records: [{ ...wentBack, problem: { code: "boot" } }],
      },
    },
    {
      title: "回到原版本时出错",
      offers: "检查更新",
      also: ["A-NAS 可能无法正常运行，请按部署手册的“回滚或恢复”处理"],
      status: { phase: "rolled-back", problem: { code: "rollback", detail: "FAIL" } },
    },
    {
      title: "无法检查更新",
      offers: "重试",
      also: ["无法读取候选版本", "今天 03:10 · 由 owner 发起 · 无法读取候选版本"],
      status: {
        phase: "check-failed",
        problem: { code: "candidate" },
        records: [{ at, kind: "check-failed", by: "owner", problem: { code: "candidate" } }],
      },
    },
  ])("$title", async ({ title, also = [], offers, status }) => {
    open({ candidate: nextVersion, ...status });
    expect(await heading(title)).toBeVisible();
    for (const text of also) expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(检查更新|下载|安装|重试)$/ })?.textContent).toBe(offers);
  });

  it("shows the download as it goes", async () => {
    open({
      phase: "downloading",
      running: true,
      candidate: nextVersion,
      downloadBytes: 400 << 20,
      downloadedBytes: 100 << 20,
    });
    expect(await heading(`正在下载 ${next}`)).toBeVisible();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
    expect(screen.queryByRole("button", { name: "下载" })).toBeNull();
  });
});

it("downloads a new version when asked", async () => {
  const sent = open({ phase: "available", candidate: nextVersion });
  await press("下载");
  expect(await heading(`${next} 可以安装`)).toBeVisible();
  expect(sent.actions).toEqual(["download"]);
});

it("saves the automatic download, the automatic install and its window", async () => {
  const sent = open();
  await userEvent.click(await screen.findByRole("switch", { name: "自动下载新版本" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "自动下载新版本" })).not.toBeChecked());
  expect(screen.queryByLabelText("安装时段开始")).toBeNull();
  await userEvent.click(screen.getByRole("switch", { name: "自动安装" }));
  const start = await screen.findByLabelText("安装时段开始");
  const leave = (time: string) => {
    fireEvent.change(start, { target: { value: time } });
    fireEvent.blur(start);
  };
  // The same time twice is no window: nothing is saved, which would lock the field.
  await waitFor(() => expect(start).toBeEnabled());
  leave("05:00");
  expect(screen.getByText("开始与结束要是两个不同的时间")).toBeVisible();
  expect(start).toBeEnabled();
  leave("23:30");
  const saved = { autoDownload: false, autoInstall: true, windowStart: "03:00", windowEnd: "05:00" };
  await waitFor(() =>
    expect(sent.settings).toEqual([{ ...saved, autoInstall: false }, saved, { ...saved, windowStart: "23:30" }]),
  );
});

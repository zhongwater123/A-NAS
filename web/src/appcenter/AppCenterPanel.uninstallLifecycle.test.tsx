import { focusManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse } from "msw";
import { expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { AppStatus } from "../api.generated";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { app, job } from "../test/handlers/apps";
import { apiError, http, server } from "../test/server";
import { AppCenterPanel } from "./AppCenterPanel";

const original = app("memos", {
  state: "installed",
  running: 1,
  total: 1,
  webPort: 5230,
  job: job({ state: "succeeded", startedAt: "2026-01-01T00:00:00Z" }),
});
const uninstallJob = job({ action: "uninstall", startedAt: "2026-01-01T00:02:00Z" });
const updatedInstallJob = job({ state: "succeeded", startedAt: "2026-01-01T00:01:00Z" });

function setup(
  mode: "ok" | "lost" | "wrong" | "gateway" | "terminal" | "older" | "refused" | "accepted-lag" | "held" = "ok",
) {
  setSession(session());
  let items: AppStatus[] = [original, app("navidrome")];
  let reads = 0;
  let listFailure = false;
  let heldSignal: AbortSignal | undefined;
  let posts = 0;
  const receipt = deferred();
  server.use(
    http.get("/api/v1/apps", ({ response }) => {
      reads++;
      if (listFailure) return response(503).json(apiError("apps_unavailable"));
      return response(200).json({ dataSource: "simulated", apps: items });
    }),
    http.post("/api/v1/apps/{appId}/uninstall", async ({ request, response }) => {
      posts++;
      if (mode === "refused") return response(409).json(apiError("app_busy"));
      if (mode === "wrong") return response(202).json(updatedInstallJob);
      if (mode === "terminal") return response(202).json({ ...uninstallJob, state: "succeeded" });
      if (mode === "older") return response(202).json({ ...uninstallJob, startedAt: "2025-12-31T23:59:00Z" });
      if (mode === "accepted-lag") return response(202).json(uninstallJob);
      if (mode === "held") {
        heldSignal = request.signal;
        await receipt.promise;
        return response(202).json(uninstallJob);
      }
      items = [{ ...original, state: "uninstalling", job: uninstallJob }, app("navidrome")];
      if (mode === "lost") return response.untyped(HttpResponse.error());
      if (mode === "gateway") return response(503).json(apiError("apps_unavailable"));
      return response(202).json(uninstallJob);
    }),
  );
  const mounted = render(<AppCenterPanel />);
  const refresh = async (next: AppStatus[], failed = false) => {
    items = next;
    listFailure = failed;
    const before = reads;
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await waitFor(() => expect(reads).toBeGreaterThan(before));
  };
  const open = async () => {
    const nav = await screen.findByRole("navigation", { name: "应用中心导航" });
    fireEvent.click(within(nav).getByRole("button", { name: /已安装/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Memos，已安装" }));
    const more = screen.getByRole("button", { name: "更多操作" });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "卸载" }));
    const dialog = screen.getByRole("dialog", { name: "确认卸载Memos" });
    return { dialog, more, confirm: within(dialog).getByRole("button", { name: "确认卸载" }) };
  };
  const cleanup = () => {
    receipt.resolve();
    mounted.unmount();
    focusManager.setFocused(undefined);
    setSession();
  };
  return { refresh, open, reads: () => reads, posts: () => posts, signal: () => heldSignal, receipt, cleanup };
}

it.each(["new job", "available", "same busy", "missing"] as const)(
  "retires the old unsubmitted uninstall confirmation when a read observes %s",
  async (change) => {
    const fx = setup();
    try {
      const { dialog, confirm } = await fx.open();
      expect(confirm).toBeEnabled();
      let next: AppStatus[];
      if (change === "new job") {
        next = [{ ...original, version: "2.0", job: updatedInstallJob }, app("navidrome")];
      } else if (change === "available") {
        next = [
          { ...original, state: "available", running: 0, total: 0, job: { ...uninstallJob, state: "succeeded" } },
          app("navidrome"),
        ];
      } else if (change === "same busy") {
        next = [{ ...original, state: "uninstalling", job: uninstallJob }, app("navidrome")];
      } else {
        next = [app("navidrome")];
      }
      await fx.refresh(next);
      // Check the successful read reached the real underlying detail or list,
      // not merely that the handler was called.
      if (change === "new job") await waitFor(() => expect(document.body).toHaveTextContent("2.0"));
      else if (change === "available")
        await waitFor(() => expect(within(document.querySelector("main")!).getByText("安装")).toBeInTheDocument());
      else if (change === "same busy")
        await waitFor(() => expect(document.querySelector("[aria-label='卸载进度']")).toBeInTheDocument());
      else await waitFor(() => expect(document.querySelector("main")?.textContent).not.toContain("Memos"));
      expect.soft(dialog.isConnected).toBe(false);
      expect.soft(document.querySelector("main")).not.toHaveAttribute("inert");
      if (confirm.isConnected && !(confirm as HTMLButtonElement).disabled) {
        fireEvent.click(confirm);
        await waitFor(() => expect(fx.posts()).toBeGreaterThan(0));
      }
      expect.soft(fx.posts()).toBe(0);
    } finally {
      fx.cleanup();
    }
  },
);

it("does not submit while another app has a current job", async () => {
  const fx = setup();
  try {
    const { confirm } = await fx.open();
    await fx.refresh([original, app("navidrome", { state: "installing", job: job({ appId: "navidrome" }) })]);
    await waitFor(() => expect(document.querySelector("[aria-label='有任务进行中']")).toBeInTheDocument());
    if (confirm.isConnected && !(confirm as HTMLButtonElement).disabled) {
      fireEvent.click(confirm);
      await waitFor(() => expect(fx.posts()).toBeGreaterThan(0));
    }
    expect(fx.posts()).toBe(0);
  } finally {
    fx.cleanup();
  }
});

it("allows an explicitly confirmed current uninstall after an unrelated metadata refresh", async () => {
  const fx = setup();
  try {
    const { dialog, confirm } = await fx.open();
    await fx.refresh([{ ...original, running: 0, version: "2.0" }, app("navidrome")]);
    await waitFor(() => expect(document.body).toHaveTextContent("2.0"));
    expect(dialog.isConnected).toBe(true);
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(() => expect(fx.posts()).toBe(1));
    await screen.findByRole("region", { name: "卸载进度" });
    expect(dialog.isConnected).toBe(false);
  } finally {
    fx.cleanup();
  }
});

it.each(["lost", "gateway", "wrong", "terminal", "older"] as const)(
  "keeps %s uninstall receipt unknown and refreshes with GET only",
  async (mode) => {
    const fx = setup(mode);
    try {
      const { confirm } = await fx.open();
      const before = fx.reads();
      fireEvent.click(confirm);
      await waitFor(() => expect(fx.posts()).toBe(1));
      // Old code either closes on a wrong job or re-enables the same button
      // without a status read. Preserve the real UI evidence before trying again.
      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "正在等待卸载回执" })).toBeNull();
        expect(
          confirm.isConnected
            ? !(confirm as HTMLButtonElement).disabled ||
                fx.reads() > before ||
                !!screen.queryByRole("dialog", { name: "卸载状态未确认" })
            : true,
        ).toBe(true);
      });
      const unknown = screen.queryByRole("dialog", { name: "卸载状态未确认" });
      if (unknown) await waitFor(() => expect(fx.reads()).toBeGreaterThan(before));
      expect.soft(fx.reads()).toBeGreaterThan(before);
      expect.soft(unknown).toBeInTheDocument();
      if (confirm.isConnected && !(confirm as HTMLButtonElement).disabled) fireEvent.click(confirm);
      if (unknown) {
        const readsBefore = fx.reads();
        fireEvent.click(within(unknown).getByRole("button", { name: "刷新卸载状态" }));
        await waitFor(() => expect(fx.reads()).toBeGreaterThan(readsBefore));
      }
      // Give post admission a turn to reach the MSW fixture.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect.soft(fx.posts()).toBe(1);
    } finally {
      fx.cleanup();
    }
  },
);

it("does not let a confirmed job be submitted again while the catalogue read still shows the old app", async () => {
  const fx = setup("accepted-lag");
  try {
    const { confirm } = await fx.open();
    const before = fx.reads();
    fireEvent.click(confirm);
    await waitFor(() => expect(fx.posts()).toBe(1));
    await waitFor(() => expect(fx.reads()).toBeGreaterThan(before));
    await waitFor(() =>
      expect(
        !confirm.isConnected ||
          !(confirm as HTMLButtonElement).disabled ||
          !!screen.queryByRole("dialog", { name: "卸载已提交" }),
      ).toBe(true),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "正在等待卸载回执" })).toBeNull());
    const accepted = screen.queryByRole("dialog", { name: "卸载已提交" });
    expect.soft(accepted).toBeInTheDocument();
    if (!accepted && !confirm.isConnected) {
      // Old UI immediately returns to stale installed detail and enables the
      // exact same destructive confirmation again.
      fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "卸载" }));
      fireEvent.click(screen.getByRole("button", { name: "确认卸载" }));
      await waitFor(() => expect(fx.posts()).toBe(2));
    }
    expect.soft(fx.posts()).toBe(1);
    if (accepted) {
      await fx.refresh([{ ...original, state: "uninstalling", job: uninstallJob }, app("navidrome")]);
      await screen.findByRole("region", { name: "卸载进度" });
    }
  } finally {
    fx.cleanup();
  }
});

it("keeps the submitted uninstall owner visible when the catalogue temporarily omits the target", async () => {
  const fx = setup("held");
  try {
    const { confirm } = await fx.open();
    fireEvent.click(confirm);
    await waitFor(() => expect(fx.posts()).toBe(1));
    await fx.refresh([app("navidrome")]);
    await waitFor(() => expect(document.querySelector("main")?.textContent).not.toContain("Memos"));
    expect.soft(screen.queryByRole("dialog", { name: /卸载/ })).toBeInTheDocument();
    expect.soft(screen.queryByRole("button", { name: "确认卸载" })?.hasAttribute("disabled") ?? true).toBe(true);
    const before = fx.reads();
    fx.receipt.resolve();
    await waitFor(() => expect(fx.reads()).toBeGreaterThan(before));
    expect.soft(screen.queryByRole("dialog", { name: /卸载/ })).toBeInTheDocument();
    expect(fx.posts()).toBe(1);
    const refresh = screen.queryByRole("button", { name: "刷新卸载状态" });
    if (refresh) {
      const count = fx.reads();
      fireEvent.click(refresh);
      await waitFor(() => expect(fx.reads()).toBeGreaterThan(count));
    }
    expect(fx.posts()).toBe(1);
  } finally {
    fx.cleanup();
  }
});

it("locks confirmation after an observed failed list read and allows a fresh accurate confirmation", async () => {
  const fx = setup();
  try {
    const { confirm } = await fx.open();
    await fx.refresh([original, app("navidrome")], true);
    await screen.findByText("连接中断，正在显示上次读取的应用状态");
    expect(confirm).toBeDisabled();
    expect(fx.posts()).toBe(0);
    await fx.refresh([original, app("navidrome")]);
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    await screen.findByRole("region", { name: "卸载进度" });
    expect(fx.posts()).toBe(1);
  } finally {
    fx.cleanup();
  }
});

it("revalidates a definite busy rejection without automatically retrying", async () => {
  const fx = setup("refused");
  try {
    const { confirm } = await fx.open();
    const before = fx.reads();
    fireEvent.click(confirm);
    await waitFor(() => expect(fx.posts()).toBe(1));
    await waitFor(() => expect(fx.reads()).toBeGreaterThan(before));
    expect(await screen.findByRole("button", { name: "确认卸载" })).toBeEnabled();
    expect(screen.queryByRole("dialog", { name: "卸载状态未确认" })).toBeNull();
    expect(fx.posts()).toBe(1);
  } finally {
    fx.cleanup();
  }
});

it("retires the client receipt wait at the existing App Center deadline, without resending", async () => {
  const fx = setup("held");
  try {
    const { confirm } = await fx.open();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(confirm);
    await waitFor(() => expect(fx.signal()).toBeDefined());
    expect(fx.posts()).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(119_000));
    expect(fx.signal()?.aborted).toBe(false);
    expect(screen.queryByRole("dialog", { name: "卸载状态未确认" })).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(fx.signal()?.aborted).toBe(true);
    const unknown = await screen.findByRole("dialog", { name: "卸载状态未确认" });
    expect(unknown).toBeVisible();
    if (unknown) {
      const reads = fx.reads();
      fireEvent.click(within(unknown).getByRole("button", { name: "刷新卸载状态" }));
      await waitFor(() => expect(fx.reads()).toBeGreaterThan(reads));
    }
    expect(fx.posts()).toBe(1);
    fx.receipt.resolve();
    await act(async () => {});
    if (unknown) expect(screen.getByRole("dialog", { name: "卸载状态未确认" })).toBeVisible();
    expect(fx.posts()).toBe(1);
  } finally {
    fx.cleanup();
    vi.useRealTimers();
  }
});

import { focusManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vitest";

import { setSession } from "../api/client";
import type { AppStatus } from "../api.generated";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { app, job, memosPlan } from "../test/handlers/apps";
import { http, server } from "../test/server";
import { AppCenterPanel } from "./AppCenterPanel";

it("retires an unsubmitted install review when the catalog reports the app is already installing", async () => {
  setSession(session());
  const available = app("memos");
  let items: AppStatus[] = [available, app("navidrome")];
  let reads = 0;
  let plans = 0;
  let posts = 0;
  server.use(
    http.get("/api/v1/apps", ({ response }) => {
      reads++;
      return response(200).json({ dataSource: "simulated", apps: items });
    }),
    http.get("/api/v1/apps/{appId}/plan", ({ response }) => {
      plans++;
      return response(200).json(memosPlan);
    }),
    http.post("/api/v1/apps/{appId}/install", ({ response }) => {
      posts++;
      return response(202).json(job());
    }),
  );
  const mounted = render(<AppCenterPanel />);
  const refresh = async (next: AppStatus[]) => {
    items = next;
    const before = reads;
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await waitFor(() => expect(reads).toBeGreaterThan(before));
  };
  try {
    fireEvent.click(await screen.findByRole("button", { name: "安装 Memos" }));
    const review = await screen.findByRole("dialog", { name: "安装计划" });
    await within(review).findByText("app-memos");
    const confirm = within(review).getByRole("button", { name: "确认安装" });
    expect(confirm).toBeEnabled();
    expect(plans).toBe(1);
    await refresh([{ ...available, state: "installing", job: job() }, app("navidrome")]);
    await waitFor(() => expect(document.querySelector("main [aria-label='安装进度']")).toBeInTheDocument());
    expect.soft(review.isConnected).toBe(false);
    expect.soft(confirm.isConnected && !(confirm as HTMLButtonElement).disabled).toBe(false);
    expect.soft(document.querySelector("main")).not.toHaveAttribute("inert");
    expect(posts).toBe(0);
    expect(plans).toBe(1);

    await refresh([available, app("navidrome")]);
    const install = await screen.findByRole("button", { name: "安装" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(plans).toBe(1);
    fireEvent.click(install);
    const fresh = await screen.findByRole("dialog", { name: "安装计划" });
    await within(fresh).findByText("app-memos");
    expect(within(fresh).getByRole("button", { name: "确认安装" })).toBeEnabled();
    expect(plans).toBe(2);
    expect(posts).toBe(0);
  } finally {
    mounted.unmount();
    focusManager.setFocused(undefined);
    setSession();
  }
});

it("retires a pending plan read when the current app ceases to be available", async () => {
  setSession(session());
  const available = app("memos");
  let items: AppStatus[] = [available];
  const held = deferred();
  let planSignal: AbortSignal | undefined;
  let plans = 0;
  let posts = 0;
  server.use(
    http.get("/api/v1/apps", ({ response }) => response(200).json({ dataSource: "simulated", apps: items })),
    http.get("/api/v1/apps/{appId}/plan", async ({ request, response }) => {
      plans++;
      planSignal = request.signal;
      await held.promise;
      return response(200).json(memosPlan);
    }),
    http.post("/api/v1/apps/{appId}/install", ({ response }) => {
      posts++;
      return response(202).json(job());
    }),
  );
  const mounted = render(<AppCenterPanel />);
  try {
    fireEvent.click(await screen.findByRole("button", { name: "安装 Memos" }));
    expect(await screen.findByRole("dialog", { name: "安装计划" })).toBeInTheDocument();
    await waitFor(() => expect(planSignal).toBeDefined());
    items = [{ ...available, state: "installing", job: job() }];
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await waitFor(() => expect(document.querySelector("main [aria-label='安装进度']")).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(planSignal?.aborted).toBe(true);
    await act(async () => held.resolve());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(plans).toBe(1);
    expect(posts).toBe(0);
  } finally {
    held.resolve();
    mounted.unmount();
    focusManager.setFocused(undefined);
    setSession();
  }
});

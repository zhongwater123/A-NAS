import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { other, reader, version, workspaceHandlers, workspacePage, workspaceStore } from "../test/handlers/workspace";
import { apiError, http, server } from "../test/server";
import type { WorkspacePage } from "./api";
import * as workspaceAPI from "./api";
import { WorkspacePanel } from "./WorkspacePanel";

const existing = () => workspacePage("page_existing", "既有页面", [version(1)]);
const summaries = (pages: WorkspacePage[]) =>
  pages.map(({ id, title, createdAt, createdBy, latest, presence }) => ({
    id,
    title,
    createdAt,
    createdBy,
    latest,
    presence,
  }));
const html = (title: string, name = `${title}.html`) =>
  new File([`<!doctype html><title>${title}</title><p>fixture</p>`], name, { type: "text/html" });
const choose = (container: HTMLElement, files: File[]) => {
  fireEvent.change(container.querySelector<HTMLInputElement>('header input[type="file"]')!, { target: { files } });
};
const drop = (container: HTMLElement, files: File[]) => {
  const window = container.querySelector("header")!.parentElement!;
  fireEvent.drop(window, { dataTransfer: { files, types: ["Files"] } });
};

beforeEach(() => setSession(session({ id: reader.id, username: reader.name, role: "member" })));
afterEach(() => {
  setSession();
  vi.restoreAllMocks();
});

it("refreshes once after the whole serial batch, preserving same names, joined drops and file-specific refusals", async () => {
  const store = workspaceStore([existing()]);
  const first = deferred();
  const last = deferred();
  let reads = 0;
  const attempts: string[] = [];
  server.use(...workspaceHandlers(store));
  server.use(
    http.get("/api/v1/workspace/pages", ({ response }) => {
      if (++reads === 2)
        store.pages.unshift(workspacePage("page_other", "并发成员新增", [version(1, { savedBy: other })]));
      return response(200).json({ items: summaries(store.pages) });
    }),
    http.post("/api/v1/workspace/pages", async ({ query, response }) => {
      const name = query.get("name")!;
      attempts.push(name);
      if (attempts.length === 1) await first.promise;
      if (name === "拒绝.html") return response(422).json(apiError("validation_failed"));
      if (attempts.length === 3) await last.promise;
    }),
  );
  const { container } = render(<WorkspacePanel userId={reader.id} admin={false} />);
  try {
    await screen.findByRole("link", { name: /既有页面/ });
    choose(container, [html("甲", "同名.html")]);
    await waitFor(() => expect(attempts).toEqual(["同名.html"]));
    drop(container, [html("拒绝"), html("丙", "同名.html")]);
    first.resolve();
    await waitFor(() => expect(attempts).toEqual(["同名.html", "拒绝.html", "同名.html"]));
    expect(reads).toBe(1);
    expect(screen.getByRole("button", { name: "正在上传…" })).toBeDisabled();
    expect(screen.queryByRole("link", { name: /甲/ })).toBeNull();

    last.resolve();
    expect(await screen.findByText("已上传 2 个页面")).toBeTruthy();
    expect(await screen.findByRole("link", { name: /并发成员新增/ })).toBeTruthy();
    expect((await screen.findByRole("link", { name: /甲/ })).getAttribute("href")).not.toBe(
      (await screen.findByRole("link", { name: /丙/ })).getAttribute("href"),
    );
    expect(reads).toBe(2);
    expect(store.uploads.map((sent) => sent.name)).toEqual(["同名.html", "同名.html"]);
  } finally {
    first.resolve();
    last.resolve();
  }
});

it("replaces an older first read even before there is cached list data", async () => {
  const store = workspaceStore();
  const old = deferred();
  const reads: AbortSignal[] = [];
  server.use(...workspaceHandlers(store));
  server.use(
    http.get("/api/v1/workspace/pages", async ({ request, response }) => {
      reads.push(request.signal);
      if (reads.length === 1) {
        await old.promise;
        return response(200).json({ items: [] });
      }
      return response(200).json({ items: summaries(store.pages) });
    }),
  );
  const { container } = render(<WorkspacePanel userId={reader.id} admin={false} />);
  try {
    await waitFor(() => expect(reads).toHaveLength(1));
    choose(container, [html("先打开的页面")]);
    expect(await screen.findByRole("link", { name: /先打开的页面/ })).toBeTruthy();
    expect(reads).toHaveLength(2);
    expect(reads[0].aborted).toBe(true);
    await act(async () => old.resolve());
    expect(screen.queryByText("还没有页面")).toBeNull();
    expect(store.uploads).toHaveLength(1);
  } finally {
    old.resolve();
  }
});

it.each(["network", "malformed", "wrong status"])(
  "keeps the last complete list after a %s read and retries only GET",
  async (failure) => {
    const store = workspaceStore([existing()]);
    let reads = 0;
    server.use(...workspaceHandlers(store));
    server.use(
      http.get("/api/v1/workspace/pages", ({ response }) => {
        if (++reads === 2) {
          if (failure === "network") return HttpResponse.error();
          if (failure === "malformed") return Response.json({ items: [{ id: "incomplete" }] });
          return Response.json({ items: [] }, { status: 206 });
        }
        return response(200).json({ items: summaries(store.pages) });
      }),
    );
    const { container } = render(<WorkspacePanel userId={reader.id} admin={false} />);
    const previous = await screen.findByRole("link", { name: /既有页面/ });
    choose(container, [html("已确认文件")]);
    const retry = await screen.findByRole("button", { name: "重新读取列表" });
    expect(screen.getByText("未能更新列表，正在显示上次读取的页面。")).toBeTruthy();
    expect(screen.getByRole("link", { name: /既有页面/ })).toBe(previous);
    expect(screen.queryByRole("link", { name: /已确认文件/ })).toBeNull();
    expect(screen.getByText("已上传“已确认文件”")).toBeTruthy();
    fireEvent.click(retry);
    expect(await screen.findByRole("link", { name: /已确认文件/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重新读取列表" })).toBeNull();
    expect(reads).toBe(3);
    expect(store.uploads.map(({ name }) => name)).toEqual(["已确认文件.html"]);
  },
);

it.each(["lost", "malformed", "wrong actor", "wrong status"])(
  "checks the list without reporting a %s creation receipt as successful or sending another POST",
  async (failure) => {
    const store = workspaceStore([existing()]);
    const attempts: string[] = [];
    let reads = 0;
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    server.use(...workspaceHandlers(store));
    server.use(
      http.get("/api/v1/workspace/pages", ({ response }) => {
        reads++;
        return response(200).json({ items: summaries(store.pages) });
      }),
      http.post("/api/v1/workspace/pages", ({ query, response }) => {
        attempts.push(query.get("name")!);
        const saved = workspacePage("page_created", "服务端保存的页面", [version(1)]);
        store.pages.unshift(saved);
        if (failure === "lost") return HttpResponse.error();
        if (failure === "wrong actor") return response(201).json({ ...saved, createdBy: other });
        return Response.json(failure === "malformed" ? { id: saved.id, title: saved.title } : saved, {
          status: failure === "malformed" ? 201 : 200,
        });
      }),
    );
    const { container } = render(<WorkspacePanel userId={reader.id} admin={false} />);
    await screen.findByRole("link", { name: /既有页面/ });
    choose(container, [html("需核对"), html("此文件未发送")]);
    expect(await screen.findByText(/“需核对.html”上传结果未确认/)).toBeTruthy();
    expect(await screen.findByRole("link", { name: /服务端保存的页面/ })).toBeTruthy();
    expect(screen.queryByText(/^已上传/)).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(attempts).toEqual(["需核对.html"]);
    expect(reads).toBe(2);
  },
);

it.each(["close", "switch account"])("retires the remaining queue and final list refresh on %s", async (outcome) => {
  const store = workspaceStore([existing()]);
  const response = deferred();
  const upload = vi.spyOn(workspaceAPI, "createPage");
  let accountChanged = false;
  let reads = 0;
  const attempts: string[] = [];
  server.use(...workspaceHandlers(store));
  server.use(
    http.get("/api/v1/workspace/pages", ({ response }) => {
      reads++;
      const pages = accountChanged
        ? [workspacePage("page_other", "新账号页面", [version(1, { savedBy: other })])]
        : store.pages;
      return response(200).json({ items: summaries(pages) });
    }),
    http.post("/api/v1/workspace/pages", async ({ query }) => {
      attempts.push(query.get("name")!);
      await response.promise;
    }),
  );
  const panel = render(<WorkspacePanel userId={reader.id} admin={false} />);
  try {
    await screen.findByRole("link", { name: /既有页面/ });
    choose(panel.container, [html("已提交"), html("不应提交")]);
    await waitFor(() => expect(attempts).toEqual(["已提交.html"]));
    if (outcome === "close") panel.unmount();
    else {
      accountChanged = true;
      setSession(session({ id: other.id, username: other.name, role: "member" }, { csrfToken: "new-csrf" }));
      panel.rerender(<WorkspacePanel userId={other.id} admin={false} />);
      expect(screen.queryByRole("link", { name: /既有页面/ })).toBeNull();
      await screen.findByRole("link", { name: /新账号页面/ });
    }
    await act(async () => {
      response.resolve();
      await upload.mock.results[0].value;
    });
    expect(attempts).toEqual(["已提交.html"]);
    expect(reads).toBe(outcome === "close" ? 1 : 2);
    expect(screen.queryByText(/^已上传/)).toBeNull();
  } finally {
    response.resolve();
  }
});

it("keeps accepting a new batch while the previous batch's final read is in progress", async () => {
  const store = workspaceStore([existing()]);
  const first = deferred();
  const reads: AbortSignal[] = [];
  server.use(...workspaceHandlers(store));
  server.use(
    http.get("/api/v1/workspace/pages", async ({ request, response }) => {
      reads.push(request.signal);
      const snapshot = summaries(store.pages);
      if (reads.length === 2) await first.promise;
      return response(200).json({ items: snapshot });
    }),
  );
  const { container } = render(<WorkspacePanel userId={reader.id} admin={false} />);
  try {
    await screen.findByRole("link", { name: /既有页面/ });
    choose(container, [html("第一批")]);
    await waitFor(() => expect(reads).toHaveLength(2));
    expect(screen.getByRole("button", { name: "上传页面" })).toBeEnabled();
    drop(container, [html("第二批")]);
    expect(await screen.findByRole("link", { name: /第二批/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /第一批/ })).toBeTruthy();
    expect(reads).toHaveLength(3);
    expect(reads[1].aborted).toBe(true);
    expect(store.uploads.map(({ name }) => name)).toEqual(["第一批.html", "第二批.html"]);
    await act(async () => first.resolve());
    expect(screen.getByRole("link", { name: /第二批/ })).toBeTruthy();
  } finally {
    first.resolve();
  }
});

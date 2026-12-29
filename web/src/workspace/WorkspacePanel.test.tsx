import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { AgentTokens } from "../settings/AgentTokens";
import { deferred } from "../test/deferred";
import { user as account, session } from "../test/fixtures";
import {
  addVersion,
  other,
  reader,
  version,
  type WorkspaceStore,
  workspaceHandlers,
  workspacePage,
  workspaceStore,
} from "../test/handlers/workspace";
import { apiError, http, server } from "../test/server";
import { agentTokenClient } from "./agentTokens";
import { WorkspacePanel } from "./WorkspacePanel";

let store: WorkspaceStore;
beforeEach(() => {
  setSession(session({ id: reader.id, username: reader.name, role: "member" }, { csrfToken: "csrf" }));
  agentTokenClient.clear();
  store = workspaceStore([
    workspacePage("page_prd", "家庭相册分享 PRD", [version(1), version(2, { note: "" })]),
    workspacePage("page_old", "旧方案", [version(1, { savedBy: other })]),
  ]);
  server.use(...workspaceHandlers(store));
});
afterEach(() => window.history.replaceState(null, "", "/"));

const html = (title: string) =>
  new File([`<!doctype html><title>${title}</title><p>x</p>`], `${title}.html`, { type: "text/html" });
const row = async (title: string) =>
  (await screen.findByRole("link", { name: new RegExp(title) })).closest("li") as HTMLElement;

describe("共享工作区", () => {
  it("lists the pages, each opening in a browser tab of its own", async () => {
    render(<WorkspacePanel userId={reader.id} admin={false} />);
    const pages = await screen.findByRole("list", { name: "页面" });
    const links = await within(pages).findAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      expect.stringContaining("家庭相册分享 PRD"),
      expect.stringContaining("旧方案"),
    ]);
    expect(links[0].getAttribute("href")).toBe("/workspace/page_prd");
    expect(links[0].getAttribute("target")).toBe("anas-workspace-page_prd");
    // noopener would make a browser open a new tab on every click.
    expect(links[0].getAttribute("rel")).toBeNull();
    // The window shows no page itself.
    expect(screen.queryByTitle(/^页面：/)).toBeNull();
    expect(screen.queryByRole("button", { name: "成员" })).toBeNull();
  });

  it("shows each page as it looks, in a frame that runs none of its scripts", async () => {
    render(<WorkspacePanel userId={reader.id} admin={false} />);
    const sheet = within(await row("家庭相册分享 PRD")).getByTitle("缩略图：家庭相册分享 PRD");
    expect(sheet.getAttribute("src")).toBe("/api/v1/workspace/pages/page_prd/versions/2/view");
    // Nothing allowed: a page's scripts run only once a member opens it.
    expect(sheet.getAttribute("sandbox")).toBe("");
    // A tall page shows its top, with no scrollbar down the sheet's edge.
    expect(sheet.getAttribute("scrolling")).toBe("no");
  });

  it("narrows the pages to those whose title has the words searched for", async () => {
    const user = userEvent.setup();
    render(<WorkspacePanel userId={reader.id} admin={false} />);
    await row("旧方案");
    const search = screen.getByRole("searchbox", { name: "搜索页面" });
    await user.type(search, "prd");
    expect(screen.queryByRole("link", { name: /旧方案/ })).toBeNull();
    expect(screen.getByRole("link", { name: /家庭相册分享 PRD/ })).toBeTruthy();
    await user.type(search, "x");
    expect(screen.getByText("没有标题含“prdx”的页面")).toBeTruthy();
  });

  it("keeps the device's own screen's flag on the tabs it opens", async () => {
    window.history.replaceState(null, "", "/?local-console=1");
    render(<WorkspacePanel userId={reader.id} admin={false} />);
    const link = await screen.findByRole("link", { name: /家庭相册分享 PRD/ });
    expect(link.getAttribute("href")).toBe("/workspace/page_prd?local-console=1");
  });

  it("uploads an HTML file as a new page and offers to open it", async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const { container } = render(<WorkspacePanel userId={reader.id} admin={false} />);
    await row("家庭相册分享 PRD");
    const input = container.querySelector<HTMLInputElement>('header input[type="file"]');
    await user.upload(input as HTMLInputElement, html("新的 PRD"));
    await screen.findByRole("link", { name: /新的 PRD/ });
    expect(store.uploads).toEqual([
      { name: "新的 PRD.html", body: expect.stringContaining("<title>新的 PRD</title>") },
    ]);
    const toast = (await screen.findByText("已上传“新的 PRD”")).parentElement as HTMLElement;
    await user.click(within(toast).getByRole("button", { name: "打开" }));
    expect(open).toHaveBeenCalledWith("/workspace/page_3", "anas-workspace-page_3");
  });

  it("makes each HTML file chosen or dropped a page of its own", async () => {
    const user = userEvent.setup();
    const { container } = render(<WorkspacePanel userId={reader.id} admin={false} />);
    await row("家庭相册分享 PRD");
    const input = container.querySelector<HTMLInputElement>('header input[type="file"]');
    await user.upload(input as HTMLInputElement, [html("甲"), html("乙")]);
    await screen.findByText("已上传 2 个页面");
    const panel = screen.getByRole("searchbox", { name: "搜索页面" }).closest("header")?.parentElement as HTMLElement;
    const notes = new File(["notes"], "notes.txt", { type: "text/plain" });
    fireEvent.drop(panel, { dataTransfer: { files: [html("丙"), notes], types: ["Files"] } });
    await screen.findByText("已上传“丙”");
    expect(screen.getByText("只能上传 .html 文件")).toBeTruthy();
    expect(store.uploads.map((upload) => upload.name)).toEqual(["甲.html", "乙.html", "丙.html"]);
  });

  it("adds the files dropped while pages upload to the same batch", async () => {
    const user = userEvent.setup();
    // The first page sent waits for the service until it is let through.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    let sent = 0;
    server.use(
      http.post("/api/v1/workspace/pages", async () => {
        if (++sent === 1) await held;
      }),
    );
    const { container } = render(<WorkspacePanel userId={reader.id} admin={false} />);
    await row("家庭相册分享 PRD");
    const input = container.querySelector<HTMLInputElement>('header input[type="file"]');
    await user.upload(input as HTMLInputElement, [html("甲")]);
    await screen.findByRole("button", { name: "正在上传…" });
    const panel = screen.getByRole("searchbox", { name: "搜索页面" }).closest("header")?.parentElement as HTMLElement;
    const empty = new File([], "空.html", { type: "text/html" });
    fireEvent.drop(panel, { dataTransfer: { files: [html("乙"), empty], types: ["Files"] } });
    release();
    // Still one batch: a toast for its pages, one for the file left out, busy to the last page.
    expect(await screen.findByText("已上传 2 个页面")).toBeTruthy();
    expect(screen.getByText("空.html：文件是空的")).toBeTruthy();
    expect(screen.queryByText(/^已上传“/)).toBeNull();
    expect(screen.getByRole("button", { name: "上传页面" })).toBeTruthy();
    expect(store.uploads.map((upload) => upload.name)).toEqual(["甲.html", "乙.html"]);
  });

  it("says why a file cannot be a page before sending it", async () => {
    const user = userEvent.setup();
    const { container } = render(<WorkspacePanel userId={reader.id} admin={false} />);
    const prd = await row("家庭相册分享 PRD");
    const input = container.querySelector<HTMLInputElement>('header input[type="file"]');
    // “需求” saved as GBK, as older Windows editors do.
    const gbk = new File([new Uint8Array([0x3c, 0x70, 0x3e, 0xd0, 0xe8, 0xc7, 0xf3])], "需求.html", {
      type: "text/html",
    });
    // Moved away after it was chosen.
    const gone = html("搬走了");
    gone.arrayBuffer = () => Promise.reject(new DOMException("gone", "NotReadableError"));
    const big = html("大");
    Object.defineProperty(big, "size", { value: (20 << 20) + 1 });
    const files = [new File([], "空.html", { type: "text/html" }), gbk, gone, big, html("好")];
    await user.upload(input as HTMLInputElement, files);
    // One toast for the page and one for the rest, each reason kept, however many.
    expect(await screen.findByText("已上传“好”")).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: "原因" }));
    expect(screen.getByText("4 个文件没有上传")).toBeTruthy();
    const reasons = [
      "空.html：文件是空的",
      "需求.html：不是 UTF-8 编码，在编辑器里另存为 UTF-8 再上传",
      "搬走了.html：无法读取本地文件，可能已被修改、移动或删除",
      "大.html：页面不能超过 20 MB",
    ];
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(expect.arrayContaining(reasons));
    expect(store.uploads.map((upload) => upload.name)).toEqual(["好.html"]);
    // A new version is checked the same way.
    await user.click(within(prd).getByRole("button", { name: "更多操作：家庭相册分享 PRD" }));
    await user.click(await screen.findByRole("menuitem", { name: "上传新版本…" }));
    await user.upload(prd.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement, gbk);
    await waitFor(() => expect(screen.getAllByText(reasons[1])).toHaveLength(2));
    expect(store.uploads.map((upload) => upload.name)).toEqual(["好.html"]);
  });

  it("stops a batch at a failure the files after it would meet too", async () => {
    const user = userEvent.setup();
    const sent: string[] = [];
    server.use(
      http.post("/api/v1/workspace/pages", ({ query, response }) => {
        sent.push(query.get("name") ?? "");
        // The first is too large for the service; then the network goes.
        return sent.length === 1 ? response(413).json(apiError("request_too_large")) : HttpResponse.error();
      }),
    );
    const { container } = render(<WorkspacePanel userId={reader.id} admin={false} />);
    await row("家庭相册分享 PRD");
    const input = container.querySelector<HTMLInputElement>('header input[type="file"]');
    await user.upload(input as HTMLInputElement, [html("甲"), html("乙"), html("丙")]);
    await user.click(await screen.findByRole("button", { name: "原因" }));
    expect(screen.getByText("2 个文件没有上传")).toBeTruthy();
    expect(screen.getByText(/“乙.html”上传结果未确认/)).toBeTruthy();
    // 丙 is neither read nor sent while the result for 乙 is unknown.
    expect(sent).toEqual(["甲.html", "乙.html"]);
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(
      expect.arrayContaining(["甲.html：页面不能超过 20 MB", "丙.html：上一项的上传结果未确认，未发送"]),
    );
  });

  it("keeps a sheet busy while the file for its new version is read", async () => {
    const user = userEvent.setup();
    render(<WorkspacePanel userId={reader.id} admin={false} />);
    const prd = await row("家庭相册分享 PRD");
    const file = html("PRD");
    const read = file.arrayBuffer.bind(file);
    let finish!: () => void;
    file.arrayBuffer = () =>
      new Promise((resolve) => {
        finish = () => void read().then(resolve);
      });
    await user.click(within(prd).getByRole("button", { name: "更多操作：家庭相册分享 PRD" }));
    await user.click(await screen.findByRole("menuitem", { name: "上传新版本…" }));
    const input = prd.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement;
    await user.upload(input, file);
    // A second file chosen while this one is read would go on the same version.
    await waitFor(() => expect(input.disabled).toBe(true));
    finish();
    expect(await screen.findByText("“家庭相册分享 PRD”已保存为 v3")).toBeTruthy();
    expect(input.disabled).toBe(false);
  });

  it("takes the drop hint away when the file is dragged out of the window or the drag is given up", async () => {
    const user = userEvent.setup();
    const { container } = render(<WorkspacePanel userId={reader.id} admin={false} />);
    const sheet = await row("家庭相册分享 PRD");
    const panel = screen.getByRole("searchbox", { name: "搜索页面" }).closest("header")?.parentElement as HTMLElement;
    const drag = { dataTransfer: { files: [], types: ["Files"] } };
    // Into the window, then onto a sheet: the window is left for a part of itself.
    fireEvent.dragEnter(panel, drag);
    fireEvent.dragEnter(sheet, drag);
    fireEvent.dragLeave(panel, drag);
    expect(screen.getByText("松开以上传为新页面")).toBeTruthy();
    // Off the sheet and out of the window, or given up where it is.
    fireEvent.dragLeave(sheet, drag);
    expect(screen.queryByText("松开以上传为新页面")).toBeNull();
    // A part taken off the page under the file, here a toast that goes, never says it left.
    await user.upload(container.querySelector<HTMLInputElement>('header input[type="file"]') as HTMLInputElement, [
      html("甲"),
    ]);
    const done = await screen.findByText("已上传“甲”");
    fireEvent.dragEnter(done, drag);
    fireEvent.click(within(done.parentElement as HTMLElement).getByRole("button", { name: "关闭提示" }));
    fireEvent.dragEnter(sheet, drag);
    expect(screen.getByText("松开以上传为新页面")).toBeTruthy();
    fireEvent.dragLeave(sheet, drag);
    expect(screen.queryByText("松开以上传为新页面")).toBeNull();
    // Something other than files, such as text from the page, is no upload.
    fireEvent.dragEnter(panel, { dataTransfer: { files: [], types: ["text/plain"] } });
    expect(screen.queryByText("松开以上传为新页面")).toBeNull();
  });

  it("shows on each row whose agent is at work and who else has it open", async () => {
    store.pages[0].presence = {
      viewers: [
        { member: reader, version: 2, since: "2026-11-26T08:00:00Z" },
        { member: other, version: 2, since: "2026-11-26T08:01:00Z" },
      ],
      agents: [
        {
          member: other,
          via: { kind: "claude-code", name: "办公电脑" },
          action: "download",
          version: 2,
          at: new Date().toISOString(),
        },
      ],
    };
    render(<WorkspacePanel userId={reader.id} admin={false} />);
    const prd = await row("家庭相册分享 PRD");
    expect(within(prd).getByRole("img", { name: "正在看：bob" })).toBeTruthy();
    expect(within(prd).getByText("bob 经 办公电脑 下载了 v2")).toBeTruthy();
    const old = await row("旧方案");
    expect(within(old).queryByRole("img")).toBeNull();
  });

  it("asks before uploading over a version saved since", async () => {
    const user = userEvent.setup();
    render(<WorkspacePanel userId={reader.id} admin={false} />);
    const prd = await row("家庭相册分享 PRD");
    // bob's agent saves v3 while the list still shows v2.
    addVersion(store, "page_prd", { savedBy: other, via: { kind: "codex", name: "笔记本" } });
    await user.click(within(prd).getByRole("button", { name: "更多操作：家庭相册分享 PRD" }));
    await user.click(await screen.findByRole("menuitem", { name: "上传新版本…" }));
    await user.upload(prd.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement, html("PRD"));
    const dialog = await screen.findByRole("dialog", { name: "页面已有新版本" });
    expect(within(dialog).getByText(/bob 刚保存了 v3/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "上传为 v4" }));
    await screen.findByText("“家庭相册分享 PRD”已保存为 v4");
    expect(store.uploads).toEqual([{ name: null, base: 3, body: expect.stringContaining("<p>x</p>") }]);
  });

  it("renames a page and lets its uploader delete it into the trash", async () => {
    const user = userEvent.setup();
    render(<WorkspacePanel userId={reader.id} admin={false} />);
    const prd = await row("家庭相册分享 PRD");
    await user.click(within(prd).getByRole("button", { name: "更多操作：家庭相册分享 PRD" }));
    await user.click(await screen.findByRole("menuitem", { name: "改名…" }));
    const rename = await screen.findByRole("dialog", { name: "改名" });
    const title = within(rename).getByRole("textbox", { name: "标题" });
    await user.clear(title);
    await user.type(title, "分享 PRD");
    await user.click(within(rename).getByRole("button", { name: "保存" }));
    const renamed = await row("分享 PRD");
    // bob uploaded the old plan: alice may not delete it.
    await user.click(within(await row("旧方案")).getByRole("button", { name: "更多操作：旧方案" }));
    expect(screen.queryByRole("menuitem", { name: "删除…" })).toBeNull();
    await user.keyboard("{Escape}");
    await user.click(within(renamed).getByRole("button", { name: "更多操作：分享 PRD" }));
    await user.click(await screen.findByRole("menuitem", { name: "删除…" }));
    const confirm = await screen.findByRole("dialog", { name: "删除“分享 PRD”？" });
    expect(within(confirm).getByText(/全部 2 个版本一起移到回收站/)).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(screen.queryByRole("link", { name: /分享 PRD/ })).toBeNull());
    expect(store.pages.map((page) => page.id)).toEqual(["page_old"]);
    expect(store.trash.map((item) => item.page.id)).toEqual(["page_prd"]);
    // The toast takes it back at once.
    await user.click(await screen.findByRole("button", { name: "撤销" }));
    await row("分享 PRD");
    expect(store.trash).toEqual([]);
  });

  it("brings a deleted page back from the trash, or removes it for good", async () => {
    const user = userEvent.setup();
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    store.trash = [
      {
        page: workspacePage("page_plan", "去年的方案", [version(1), version(2)]),
        deletedBy: reader,
        deletedAt: daysAgo(2),
      },
      { page: workspacePage("page_draft", "旧草稿", [version(1)]), deletedBy: reader, deletedAt: daysAgo(5) },
      {
        page: workspacePage("page_bob", "bob 的草稿", [version(1, { savedBy: other })]),
        deletedBy: other,
        deletedAt: daysAgo(1),
      },
    ];
    render(<WorkspacePanel userId={reader.id} admin={false} />);
    await row("家庭相册分享 PRD");
    await user.click(screen.getByRole("button", { name: "回收站" }));
    const dialog = await screen.findByRole("dialog", { name: "回收站" });
    const items = await within(dialog).findByRole("list", { name: "删除的页面" });
    expect(within(items).getByText(/^alice 删除 · .+ · 2 个版本 · 28 天后清理$/)).toBeTruthy();
    // bob uploaded his draft: alice sees it in the trash, as she saw the
    // page, but only bob and administrators bring it back.
    expect(within(items).getByText("bob 的草稿")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "恢复“bob 的草稿”" })).toBeNull();

    await user.click(within(dialog).getByRole("button", { name: "恢复“去年的方案”" }));
    await row("去年的方案");
    await waitFor(() => expect(within(dialog).queryByText("去年的方案")).toBeNull());

    await user.click(within(dialog).getByRole("button", { name: "彻底删除“旧草稿”" }));
    const confirm = await screen.findByRole("dialog", { name: "彻底删除“旧草稿”？" });
    expect(within(confirm).getByText("全部 1 个版本一起删除，不能恢复。")).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "彻底删除" }));
    await waitFor(() => expect(store.trash.map((item) => item.page.id)).toEqual(["page_bob"]));
    await waitFor(() => expect(within(dialog).queryByText("旧草稿")).toBeNull());
  });

  it("retries a failed workspace trash read without closing the dialog", async () => {
    const user = userEvent.setup();
    server.use(http.get("/api/v1/workspace/trash", () => HttpResponse.error()));
    render(<WorkspacePanel userId={reader.id} admin />);
    await user.click(screen.getByRole("button", { name: "回收站" }));
    const dialog = await screen.findByRole("dialog", { name: "回收站" });
    const retry = await within(dialog).findByRole("button", { name: "重试" }, { timeout: 3_000 });
    expect(within(dialog).queryByText("回收站是空的")).toBeNull();
    server.use(...workspaceHandlers(store));
    await user.click(retry);
    expect(await within(dialog).findByText("回收站是空的")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "重试" })).toBeNull();
  });

  it("lets an administrator bring back a page someone else uploaded", async () => {
    const user = userEvent.setup();
    store.admin = true;
    store.trash = [
      {
        page: workspacePage("page_bob", "bob 的草稿", [version(1, { savedBy: other })]),
        deletedBy: other,
        deletedAt: new Date().toISOString(),
      },
    ];
    render(<WorkspacePanel userId={reader.id} admin />);
    await row("家庭相册分享 PRD");
    await user.click(screen.getByRole("button", { name: "回收站" }));
    const dialog = await screen.findByRole("dialog", { name: "回收站" });
    await user.click(await within(dialog).findByRole("button", { name: "恢复“bob 的草稿”" }));
    await row("bob 的草稿");
    expect(store.trash).toEqual([]);
  });

  it("empties the window when an administrator takes the member out", async () => {
    const user = userEvent.setup();
    const { container } = render(<WorkspacePanel userId={reader.id} admin={false} />);
    await row("家庭相册分享 PRD");
    server.use(
      http.get("/api/v1/workspace/pages", ({ response }) => response(403).json(apiError("workspace_forbidden"))),
    );
    // The next read of the list, here after an upload, is refused.
    await user.upload(
      container.querySelector<HTMLInputElement>('header input[type="file"]') as HTMLInputElement,
      html("x"),
    );
    expect(await screen.findByText("管理员没有让你使用共享工作区")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "页面" })).toBeNull();
  });

  it("gives the prompt that has Claude Code connect itself and waits for its first call", async () => {
    const user = userEvent.setup();
    // 设置 → 我的账号, open beside it, follows the same list.
    render(
      <>
        <WorkspacePanel userId={reader.id} admin={false} />
        <AgentTokens account={reader.id} />
      </>,
    );
    await user.click(screen.getByRole("button", { name: "连接 agent" }));
    const dialog = await screen.findByRole("dialog", { name: "连接 agent" });
    const name = within(dialog).getByRole("textbox", { name: "名字" });
    await user.clear(name);
    await user.type(name, "办公电脑");
    await user.click(within(dialog).getByRole("button", { name: "生成提示词" }));
    await within(dialog).findByText("把这段话发给你电脑上的 Claude Code：");
    const prompt = within(dialog).getByLabelText("提示词");
    expect(prompt.textContent).toContain(
      `claude mcp add --transport http --scope user a-nas ${location.origin}/api/v1/workspace/mcp ` +
        `--header "Authorization: Bearer anas_ws_${"0".repeat(64)}"`,
    );
    expect(store.tokens).toMatchObject([{ name: "办公电脑", kind: "claude-code" }]);
    within(dialog).getByText("等待 agent 第一次调用");
    await screen.findByText("Claude Code · 还没用过");
    store.tokens = store.tokens.map((token) => ({ ...token, lastUsedAt: new Date().toISOString() }));
    await within(dialog).findByText("已连接", undefined, { timeout: 5_000 });
    expect(screen.getByText("Claude Code · 刚刚使用")).toBeTruthy();
    // Then what to say, in this or any later conversation.
    expect(within(dialog).getByText(/开一个新对话就能用，以后每个新对话都能用，不用回到这个对话/)).toBeTruthy();
    expect(within(dialog).getByText("“把 report.html 上传到共享工作区”")).toBeTruthy();
  });

  it("tells a member whose agent has used the workspace that any new conversation of it can", async () => {
    const user = userEvent.setup();
    const at = new Date().toISOString();
    store.tokens = [
      { id: "agent:1", name: "办公电脑", kind: "claude-code", scope: "workspace", createdAt: at, lastUsedAt: at },
      { id: "agent:2", name: "笔记本", kind: "codex", scope: "workspace", createdAt: at },
    ];
    render(<WorkspacePanel userId={reader.id} admin={false} />);
    await user.click(screen.getByRole("button", { name: "连接 agent" }));
    const dialog = await screen.findByRole("dialog", { name: "连接 agent" });
    // Only the agent that has called, and when it last did: its configuration may be gone since.
    expect(
      await within(dialog).findByText(
        "“办公电脑”上的 Claude Code 刚刚用过共享工作区。它的每个新对话都能用，不用回到连接时的那个对话；新对话里没有共享工作区时，再连接一次。可以这样说：",
      ),
    ).toBeTruthy();
    expect(within(dialog).getByText("在页面里点“选取”选中元素，再说“把这个改小”")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "生成提示词" })).toBeTruthy();
  });

  it.each(["/api/v1/workspace/admin/members", "/api/v1/users"] as const)(
    "retries a failed required members-dialog read: %s",
    async (path) => {
      const user = userEvent.setup();
      store.members = [
        { id: "user:other-admin", username: "other-admin", member: false },
        { id: "user:bob", username: "bob", member: true },
      ];
      let memberReads = 0;
      let userReads = 0;
      const users = () =>
        http.get("/api/v1/users", ({ response }) => {
          userReads += 1;
          return response(200).json({
            items: [
              account({ id: "user:other-admin", username: "other-admin", role: "admin" }),
              account({ id: "user:bob", username: "bob", role: "member" }),
            ],
          });
        });
      const members = () =>
        http.get("/api/v1/workspace/admin/members", ({ response }) => {
          memberReads += 1;
          return response(200).json({ items: store.members });
        });
      server.use(
        http.get(path, () => HttpResponse.error()),
        users(),
        members(),
      );
      render(<WorkspacePanel userId="user:owner" admin />);
      await user.click(screen.getByRole("button", { name: "成员" }));
      const dialog = await screen.findByRole("dialog", { name: "成员" });
      const retry = await within(dialog).findByRole("button", { name: "重试" }, { timeout: 3_000 });
      expect(within(dialog).queryByRole("checkbox")).toBeNull();
      const healthyReads = path === "/api/v1/users" ? () => memberReads : () => userReads;
      expect(healthyReads()).toBe(1);
      server.use(users(), members());
      await user.click(retry);
      expect(await within(dialog).findByRole("checkbox", { name: /other-admin/ })).toBeDisabled();
      expect(within(dialog).getByRole("checkbox", { name: /other-admin/ })).toBeChecked();
      expect(within(dialog).getByRole("checkbox", { name: "bob" })).toBeEnabled();
      expect(healthyReads()).toBe(1);
    },
  );

  it("keeps the members shown when reading the accounts' roles again fails", async () => {
    const user = userEvent.setup();
    store.members = [
      { id: "user:other-admin", username: "other-admin", member: false },
      { id: "user:bob", username: "bob", member: true },
    ];
    let failedReads = 0;
    server.use(
      http.get("/api/v1/users", ({ response }) =>
        response(200).json({ items: [account({ id: "user:other-admin", username: "other-admin", role: "admin" })] }),
      ),
    );
    // The roles are read again when the dialog opens after the time they
    // count as fresh.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      render(<WorkspacePanel userId="user:owner" admin />);
      await user.click(screen.getByRole("button", { name: "成员" }));
      const dialog = await screen.findByRole("dialog", { name: "成员" });
      await within(dialog).findByRole("checkbox", { name: "bob" });
      await user.click(within(dialog).getByRole("button", { name: "关闭" }));
      server.use(
        http.get("/api/v1/users", () => {
          failedReads += 1;
          return HttpResponse.error();
        }),
      );
      vi.setSystemTime(Date.now() + 60_000);
      await user.click(screen.getByRole("button", { name: "成员" }));
      await waitFor(() => expect(failedReads).toBe(1));
      // Nothing on screen says that the failure has reached the dialog.
      await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
      const again = await screen.findByRole("dialog", { name: "成员" });
      expect(await within(again).findByRole("checkbox", { name: /other-admin/ })).toBeDisabled();
      expect(within(again).getByRole("checkbox", { name: "bob" })).toBeEnabled();
      expect(within(again).queryByRole("button", { name: "重试" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets administrators choose who may use it", async () => {
    const user = userEvent.setup();
    store.members = [
      { id: "user:owner", username: "owner", member: false },
      { id: "user:bob", username: "bob", member: false },
    ];
    server.use(
      http.get("/api/v1/users", ({ response }) =>
        response(200).json({
          items: [
            account({ id: "user:owner", username: "owner", role: "admin" }),
            account({ id: "user:bob", username: "bob", role: "member" }),
          ],
        }),
      ),
    );
    render(<WorkspacePanel userId="user:owner" admin />);
    await user.click(screen.getByRole("button", { name: "成员" }));
    const dialog = await screen.findByRole("dialog", { name: "成员" });
    const owner = await within(dialog).findByRole("checkbox", { name: /owner/ });
    await waitFor(() => expect((owner as HTMLInputElement).disabled).toBe(true));
    expect((owner as HTMLInputElement).checked).toBe(true);
    await user.click(within(dialog).getByRole("checkbox", { name: "bob" }));
    await waitFor(() => expect(store.members.find((item) => item.id === "user:bob")?.member).toBe(true));
  });
});

it.each(["both", "cancel-first"] as const)(
  "keeps both separately chosen new versions when their conflict confirmations overlap (%s)",
  async (decision) => {
    const user = userEvent.setup();
    const { promise: heldA, resolve: releaseA } = deferred();
    const { promise: heldB, resolve: releaseB } = deferred();
    const writes: Array<{ pageId: string; base: number; body: string }> = [];
    const reads: string[] = [];
    server.use(
      http.get("/api/v1/workspace/pages/{pageId}", ({ params, response }) => {
        const current = store.pages.find((page) => page.id === params.pageId)!;
        reads.push(params.pageId);
        return response(200).json(current);
      }),
      http.post("/api/v1/workspace/pages/{pageId}/versions", async ({ params, query, request, response }) => {
        const pageId = params.pageId;
        const base = Number(query.get("baseVersion"));
        const body = await request.text();
        writes.push({ pageId, base, body });
        if (pageId === "page_prd" && base === 2) {
          await heldA;
          return response(409).json({
            ...apiError("page_changed"),
            latest: store.pages.find((page) => page.id === pageId)!.latest,
          });
        }
        if (pageId === "page_old" && base === 1) {
          await heldB;
          return response(409).json({
            ...apiError("page_changed"),
            latest: store.pages.find((page) => page.id === pageId)!.latest,
          });
        }
        const current = store.pages.find((page) => page.id === pageId)!;
        if (current.latest.version !== base)
          return response(409).json({
            ...apiError("page_changed"),
            latest: store.pages.find((page) => page.id === pageId)!.latest,
          });
        return response(201).json(addVersion(store, pageId, {}));
      }),
    );
    render(<WorkspacePanel userId={reader.id} admin={false} />);
    const prd = await row("家庭相册分享 PRD");
    const older = await row("旧方案");
    // Both pages were displayed at their original versions when another
    // ordinary user saved new ones; first network responses are held.
    addVersion(store, "page_prd", { savedBy: other });
    addVersion(store, "page_old", { savedBy: other });
    const pick = async (card: HTMLElement, title: string, filename: string) => {
      await user.click(within(card).getByRole("button", { name: `更多操作：${title}` }));
      await user.click(await screen.findByRole("menuitem", { name: "上传新版本…" }));
      await user.upload(card.querySelector<HTMLInputElement>('input[type="file"]')!, html(filename));
    };
    try {
      await pick(prd, "家庭相册分享 PRD", "第一份");
      await waitFor(() => expect(writes).toHaveLength(1));
      // A different page can independently start its own upload before A responds.
      await pick(older, "旧方案", "第二份");
      await waitFor(() => expect(writes).toHaveLength(2));

      await act(async () => releaseA());
      const first = await screen.findByRole("dialog", { name: "页面已有新版本" });
      expect(within(first).getByText(/刚保存了 v3/)).toBeVisible();
      await act(async () => releaseB());
      // B's failure and recovery read finish while the first question is shown.
      await waitFor(() => expect(reads).toEqual(["page_prd", "page_old"]));
      expect(screen.getByRole("dialog", { name: "页面已有新版本" })).toBeVisible();
      // Settle the network and observe that A is still the first question.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(within(screen.getByRole("dialog", { name: "页面已有新版本" })).getByText(/刚保存了 v3/)).toBeVisible();
      expect(within(first).getByText(/家庭相册分享 PRD/)).toBeVisible();
      await user.click(within(first).getByRole("button", { name: decision === "both" ? "上传为 v4" : "取消" }));
      const secondButton = await screen.findByRole("button", { name: "上传为 v3" });
      const second = screen.getByRole("dialog", { name: "页面已有新版本" });
      expect(within(second).getByText(/刚保存了 v2/)).toBeVisible();
      expect(within(second).getByText(/旧方案/)).toBeVisible();
      await user.click(secondButton);
      await screen.findByText("“旧方案”已保存为 v3");
      if (decision === "both") {
        await screen.findByText("“家庭相册分享 PRD”已保存为 v4");
        expect(writes.map(({ pageId, base }) => [pageId, base])).toEqual([
          ["page_prd", 2],
          ["page_old", 1],
          ["page_prd", 3],
          ["page_old", 2],
        ]);
        expect(writes[2].body).toContain("第一份");
      } else
        expect(writes.map(({ pageId, base }) => [pageId, base])).toEqual([
          ["page_prd", 2],
          ["page_old", 1],
          ["page_old", 2],
        ]);
      expect(writes.at(-1)?.body).toContain("第二份");
    } finally {
      releaseA();
      releaseB();
    }
  },
);

it("keeps a rename prompt and its draft while another page's conflict arrives", async () => {
  const user = userEvent.setup();
  const { promise: held, resolve: release } = deferred();
  let posts = 0;
  let details = 0;
  server.use(
    http.post("/api/v1/workspace/pages/{pageId}/versions", async ({ response }) => {
      posts++;
      await held;
      return response(409).json({
        ...apiError("page_changed"),
        latest: store.pages.find((page) => page.id === "page_prd")!.latest,
      });
    }),
    http.get("/api/v1/workspace/pages/{pageId}", ({ params, response }) => {
      details++;
      return response(200).json(store.pages.find((page) => page.id === params.pageId)!);
    }),
  );
  render(
    <StrictMode>
      <WorkspacePanel userId={reader.id} admin={false} />
    </StrictMode>,
  );
  const prd = await row("家庭相册分享 PRD");
  const older = await row("旧方案");
  addVersion(store, "page_prd", { savedBy: other });
  try {
    await user.click(within(prd).getByRole("button", { name: "更多操作：家庭相册分享 PRD" }));
    await user.click(await screen.findByRole("menuitem", { name: "上传新版本…" }));
    await user.upload(prd.querySelector<HTMLInputElement>('input[type="file"]')!, html("准备上传"));
    await waitFor(() => expect(posts).toBe(1));
    await user.click(within(older).getByRole("button", { name: "更多操作：旧方案" }));
    await user.click(await screen.findByRole("menuitem", { name: "改名…" }));
    const rename = await screen.findByRole("dialog", { name: "改名" });
    const field = within(rename).getByRole("textbox", { name: "标题" });
    await user.clear(field);
    await user.type(field, "新版方案");
    await act(async () => release());
    await waitFor(() => expect(details).toBe(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(screen.getByRole("dialog", { name: "改名" })).toBe(rename);
    expect(field).toHaveValue("新版方案");
    expect(screen.queryByRole("dialog", { name: "页面已有新版本" })).toBeNull();
    await user.click(within(rename).getByRole("button", { name: "保存" }));
    await row("新版方案");
    const conflict = await screen.findByRole("dialog", { name: "页面已有新版本" });
    expect(within(conflict).getByText(/家庭相册分享 PRD/)).toBeVisible();
    await user.click(within(conflict).getByRole("button", { name: "取消" }));
    expect(posts).toBe(1);
  } finally {
    release();
  }
});

it("keeps the page owner across filtering and retires an unsent retry from the old card", async () => {
  const user = userEvent.setup();
  const { promise: held, resolve: release } = deferred();
  let posts = 0;
  let details = 0;
  server.use(
    http.post("/api/v1/workspace/pages/{pageId}/versions", async ({ response }) => {
      posts++;
      await held;
      return response(409).json({
        ...apiError("page_changed"),
        latest: store.pages.find((page) => page.id === "page_prd")!.latest,
      });
    }),
    http.get("/api/v1/workspace/pages/{pageId}", ({ params, response }) => {
      details++;
      return response(200).json(store.pages.find((page) => page.id === params.pageId)!);
    }),
  );
  render(<WorkspacePanel userId={reader.id} admin={false} />);
  const prd = await row("家庭相册分享 PRD");
  addVersion(store, "page_prd", { savedBy: other });
  try {
    await user.click(within(prd).getByRole("button", { name: "更多操作：家庭相册分享 PRD" }));
    await user.click(await screen.findByRole("menuitem", { name: "上传新版本…" }));
    await user.upload(prd.querySelector<HTMLInputElement>('input[type="file"]')!, html("原文件"));
    await waitFor(() => expect(posts).toBe(1));
    const search = screen.getByRole("searchbox", { name: "搜索页面" });
    await user.type(search, "旧方案");
    expect(screen.queryByRole("link", { name: /家庭相册分享 PRD/ })).toBeNull();
    await user.clear(search);
    const reopened = await row("家庭相册分享 PRD");
    const picker = reopened.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(picker).toBeDisabled();
    await user.click(within(reopened).getByRole("button", { name: "更多操作：家庭相册分享 PRD" }));
    expect(screen.queryByRole("menuitem", { name: "上传新版本…" })).toBeNull();
    await user.keyboard("{Escape}");
    await act(async () => release());
    await waitFor(() => expect(picker).toBeEnabled());
    expect(posts).toBe(1);
    expect(details).toBe(0);
    expect(screen.queryByRole("dialog", { name: "页面已有新版本" })).toBeNull();
  } finally {
    release();
  }
});

it.each(["partial", "wrong-id", "unchanged"] as const)(
  "does not offer another upload on an invalid conflict detail (%s)",
  async (kind) => {
    const user = userEvent.setup();
    let posts = 0;
    server.use(
      http.post("/api/v1/workspace/pages/{pageId}/versions", ({ response }) => {
        posts++;
        return response(409).json({
          ...apiError("page_changed"),
          latest: store.pages.find((page) => page.id === "page_prd")!.latest,
        });
      }),
      http.get("/api/v1/workspace/pages/{pageId}", ({ params, response }) => {
        const full = store.pages.find((page) => page.id === params.pageId)!;
        return kind === "partial"
          ? response.untyped(HttpResponse.json(full, { status: 206 }))
          : response(200).json(kind === "unchanged" ? full : { ...full, id: "unrelated" });
      }),
    );
    render(<WorkspacePanel userId={reader.id} admin={false} />);
    const prd = await row("家庭相册分享 PRD");
    if (kind !== "unchanged") addVersion(store, "page_prd", { savedBy: other });
    await user.click(within(prd).getByRole("button", { name: "更多操作：家庭相册分享 PRD" }));
    await user.click(await screen.findByRole("menuitem", { name: "上传新版本…" }));
    await user.upload(prd.querySelector<HTMLInputElement>('input[type="file"]')!, html("重新选择"));
    expect(await screen.findByText(/读不到最新版本，这个文件未重新上传/)).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "页面已有新版本" })).toBeNull();
    expect(posts).toBe(1);
  },
);

it("reconciles the list for an applied version with a lost reply after the search retires its card", async () => {
  const user = userEvent.setup();
  const { promise: held, resolve: release } = deferred();
  let listReads = 0;
  let details = 0;
  const posts: { pageId: string; base: number }[] = [];
  server.use(
    http.get("/api/v1/workspace/pages", ({ response }) => {
      listReads++;
      return response(200).json({
        items: store.pages.map(({ id, title, createdAt, createdBy, latest, presence }) => ({
          id,
          title,
          createdAt,
          createdBy,
          latest,
          presence,
        })),
      });
    }),
    http.get("/api/v1/workspace/pages/{pageId}", ({ params, response }) => {
      details++;
      return response(200).json(store.pages.find((page) => page.id === params.pageId)!);
    }),
    http.post("/api/v1/workspace/pages/{pageId}/versions", async ({ params, query, request }) => {
      expect(await request.text()).toContain("原文件");
      posts.push({ pageId: params.pageId, base: Number(query.get("baseVersion")) });
      if (posts.length === 1) addVersion(store, params.pageId, {});
      await held;
      return HttpResponse.error();
    }),
  );
  render(<WorkspacePanel userId={reader.id} admin={false} />);
  try {
    const first = await row("家庭相册分享 PRD");
    expect(within(first).getByText("v2")).toBeVisible();
    expect(listReads).toBe(1);
    await user.click(within(first).getByRole("button", { name: "更多操作：家庭相册分享 PRD" }));
    await user.click(await screen.findByRole("menuitem", { name: "上传新版本…" }));
    await user.upload(first.querySelector<HTMLInputElement>('input[type="file"]')!, html("原文件"));
    await waitFor(() => expect(posts).toEqual([{ pageId: "page_prd", base: 2 }]));
    const search = screen.getByRole("searchbox", { name: "搜索页面" });
    await user.type(search, "旧方案");
    expect(screen.queryByRole("link", { name: /家庭相册分享 PRD/ })).toBeNull();
    expect(listReads).toBe(1);
    await act(async () => release());
    expect(await screen.findByText(/上传结果未确认，请核对页面当前版本/)).toBeVisible();
    await waitFor(() => expect(listReads).toBe(2));
    await user.clear(search);
    const reopened = await row("家庭相册分享 PRD");
    expect(await within(reopened).findByText("v3")).toBeVisible();
    expect(reopened.querySelector<HTMLInputElement>('input[type="file"]')).toBeEnabled();
    expect(screen.queryByText(/已保存为 v3/)).toBeNull();
    expect(screen.queryByRole("dialog", { name: "页面已有新版本" })).toBeNull();
    expect(details).toBe(0);
    expect(posts).toEqual([{ pageId: "page_prd", base: 2 }]);
  } finally {
    release();
  }
});

it("does not reconcile a lost version reply after the workspace window itself has closed", async () => {
  const user = userEvent.setup();
  const { promise: held, resolve: release } = deferred();
  let listReads = 0;
  let posts = 0;
  const finished = deferred();
  server.use(
    http.get("/api/v1/workspace/pages", ({ response }) => {
      listReads++;
      return response(200).json({
        items: store.pages.map(({ id, title, createdAt, createdBy, latest, presence }) => ({
          id,
          title,
          createdAt,
          createdBy,
          latest,
          presence,
        })),
      });
    }),
    http.post("/api/v1/workspace/pages/{pageId}/versions", async ({ params }) => {
      posts++;
      addVersion(store, params.pageId, {});
      await held;
      finished.resolve();
      return HttpResponse.error();
    }),
  );
  const panel = render(<WorkspacePanel userId={reader.id} admin={false} />);
  try {
    const first = await row("家庭相册分享 PRD");
    await user.click(within(first).getByRole("button", { name: "更多操作：家庭相册分享 PRD" }));
    await user.click(await screen.findByRole("menuitem", { name: "上传新版本…" }));
    await user.upload(first.querySelector<HTMLInputElement>('input[type="file"]')!, html("原文件"));
    await waitFor(() => expect(posts).toBe(1));
    panel.unmount();
    await act(async () => {
      release();
      await finished.promise;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    });
    expect(listReads).toBe(1);
    expect(posts).toBe(1);
    expect(screen.queryByText(/上传结果未确认/)).toBeNull();
  } finally {
    release();
  }
});

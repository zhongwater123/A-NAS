import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { User } from "../api.generated";
import { session } from "../test/fixtures";
import { alice, membersHandlers } from "../test/handlers/users";
import { apiError, http, server } from "../test/server";
import { currentSection, openSection, openSettings, press, serveSettings } from "../test/settingsWindow";
import { fixToday } from "../test/today";

fixToday();

const owner = session().user;
const disabled: User = { ...alice, status: "disabled" };
const deletion = {
  dueAt: "2026-12-16T10:00:00Z",
  personalSpace: "transfer" as const,
  library: "delete" as const,
  started: false,
};
const waiting: User = { ...disabled, deletion };
const carol: User = { ...alice, id: "user:new", username: "carol" };
const networkError = "网络连接中断，请检查网络后重试";
const incomplete = "服务返回的内容不完整，请稍后重试";

afterEach(() => {
  setSession();
  vi.unstubAllGlobals();
});

// open shows the accounts; users is what the list answers, as a test changes it.
function open(...users: User[]) {
  const members = membersHandlers(users);
  serveSettings();
  server.use(...members.handlers);
  openSettings("users");
  return { sent: members.sent, users };
}
// readsAnswer makes every further read of the list answer this.
const readsAnswer = (answer: () => Response) => server.use(http.untyped.get("/api/v1/users", answer));

const form = (name: string) => within(screen.getByRole("form", { name }));
async function fill(label: string, text: string) {
  const field = screen.getByLabelText(label, { selector: "input" });
  await userEvent.clear(field);
  await userEvent.type(field, text);
}
async function choose(who: string, action: string) {
  await press(`${who} 的更多操作`);
  await userEvent.click(await screen.findByRole("menuitem", { name: action }));
}
async function actionsOn(who: string) {
  await press(`${who} 的更多操作`);
  const items = await screen.findAllByRole("menuitem");
  const enabled = items.filter((item) => item.getAttribute("aria-disabled") !== "true").map((item) => item.textContent);
  await userEvent.keyboard("{Escape}");
  return enabled;
}
async function addCarol() {
  await press("添加成员");
  await fill("账号", "Carol");
  await fill("初始密码", "carol password 1");
  await press("创建成员");
}
const hasRow = (who: string) => screen.queryByRole("button", { name: `${who} 的更多操作` }) !== null;
// The row of an account: its name, its role and what became of it.
const accounts = () => screen.getByRole("region", { name: "账号" });
const row = (name: string) =>
  within(accounts()).getByText(name, { selector: "strong" }).parentElement!.parentElement!.textContent;

describe("the accounts", () => {
  const viewing = ["查看个人空间…", "查看私有图库…"];

  it.each<{ fields: Partial<User>; says: string; actions: string[] }>([
    { fields: {}, says: "alice成员", actions: ["重置密码…", ...viewing, "禁用账号…"] },
    {
      fields: { status: "disabled" },
      says: "alice成员已禁用",
      actions: ["重置密码…", ...viewing, "重新启用…", "删除账号…"],
    },
    { fields: waiting, says: "alice成员待删除 · 12月16日删除", actions: [...viewing, "撤销删除…"] },
    { fields: { ...waiting, deletion: { ...deletion, started: true } }, says: "alice成员正在删除", actions: [] },
    {
      fields: { ...waiting, deletion: { ...deletion, started: true, retrying: true } },
      says: "alice成员删除未完成，将自动重试",
      actions: [],
    },
  ])("offer what can be done with one: $says", async ({ fields, says, actions }) => {
    open(owner, { ...alice, ...fields });
    expect(await screen.findByText("2 个")).toBeVisible();
    expect(row("owner")).toBe("owner你管理员");
    expect(row("alice")).toBe(says);
    expect(await actionsOn("alice")).toEqual(actions);
  });

  it("show by nickname, with the account name where it matters", async () => {
    open(owner, { ...alice, nickname: "小爱", avatarVersion: "feedface00000000" });
    await choose("小爱（alice）", "重置密码…");
    expect(screen.getByRole("form", { name: "重置 小爱（alice） 的密码" })).toBeVisible();
    expect(row("小爱")).toBe("小爱alice成员");
    expect(accounts().querySelector("img")).toHaveAttribute(
      "src",
      "/api/v1/users/user%3Aalice/avatar?v=feedface00000000",
    );
  });

  it("can be read again after a failed first read, and show a member added meanwhile", async () => {
    serveSettings();
    const { handlers } = membersHandlers([owner, alice, carol]);
    server.use(...handlers);
    readsAnswer(() => HttpResponse.error());
    openSettings("users");
    expect(await screen.findByText(networkError)).toBeVisible();
    await addCarol();
    expect(await screen.findByText("仅显示已确认添加的成员，完整账号清单尚未读取。")).toBeVisible();
    expect(row("carol")).toBe("carol成员");
    expect(hasRow("carol")).toBe(false);
    server.use(...handlers);
    await press("重新读取账号");
    expect(await screen.findByText("3 个")).toBeVisible();
    expect(hasRow("carol")).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("what an administrator does to an account", () => {
  it("adds a member after checking the name and password against the NAS rules", async () => {
    const { sent, users } = open(owner);
    await press("添加成员");
    // A browser files the initial password under the new member, not the administrator.
    expect(screen.getByRole("textbox", { name: "账号" })).toHaveAttribute("autocomplete", "username");
    await fill("账号", "Shared");
    await fill("初始密码", "carol password 1");
    await press("创建成员");
    expect(form("添加成员").getByText("“shared”留给系统使用，请换一个账号名")).toBeVisible();
    await fill("账号", "Carol");
    await fill("初始密码", "x".repeat(65));
    await press("创建成员");
    expect(form("添加成员").getByText("密码最多 64 个字符")).toBeVisible();
    expect(sent.created).toEqual([]);
    await fill("初始密码", "carol password 1");
    users.push(carol);
    await press("创建成员");
    expect(await screen.findByText("已添加成员 carol。")).toBeVisible();
    // The account field is written as the NAS stores the name while it is typed.
    expect(sent.created).toEqual([{ username: "carol", password: "carol password 1" }]);
    expect(hasRow("carol")).toBe(true);
  });

  it("says when a name is taken", async () => {
    open(owner);
    server.use(http.post("/api/v1/users", ({ response }) => response(409).json(apiError("username_unavailable"))));
    await addCarol();
    expect(await form("添加成员").findByText(/^这个账号名已被使用、留给系统/)).toBeVisible();
  });

  it("resets a password, but leads to 我的账号 for their own", async () => {
    const { sent } = open(owner, alice);
    await choose("alice", "重置密码…");
    // A browser files the new password under alice, not the administrator.
    // The hidden account field has no role or name to find it by.
    const reset = screen.getByRole("form", { name: "重置 alice 的密码" });
    expect(reset.querySelector("input[autocomplete=username]")).toHaveValue("alice");
    await fill("新密码", "temporary password 1");
    await press("确认重置");
    expect(
      await screen.findByText("已重置 alice 的密码。对方下次登录时必须先设置新密码，SMB 共享在此之前保持停用。"),
    ).toBeVisible();
    expect(sent.resets).toEqual([
      { path: "/api/v1/users/user%3Aalice/credential", body: { password: "temporary password 1" } },
    ]);

    await press("修改我的密码");
    expect(currentSection()).toHaveAccessibleName("我的账号");
    expect(screen.getByRole("form", { name: "修改密码" })).toBeVisible();
    // The request opens the form once; coming back to 我的账号 later does not.
    await openSection("概览");
    await openSection("我的账号");
    expect(screen.queryByRole("form", { name: "修改密码" })).toBeNull();
  });

  it.each([
    { scope: "space", action: "查看个人空间…", what: "个人空间", where: "可在文件管理中选择" },
    { scope: "library", action: "查看私有图库…", what: "私有图库", where: "可在相册中选择" },
  ])("starts read-only viewing of a member's $scope with a reason and password", async (viewed) => {
    const { sent } = open(owner, alice);
    await choose("alice", viewed.action);
    expect(screen.getByRole("form", { name: `查看 alice 的${viewed.what}` })).toBeVisible();
    expect(screen.getByText(new RegExp(`^查看他人${viewed.what}会写入审计`))).toBeVisible();
    await fill("查看原因", "Alice 请求找回照片");
    await fill("你的密码", "owner password 1");
    await press("开始只读查看");
    expect(
      await screen.findByText(`已开启对 alice ${viewed.what}的只读查看，${viewed.where}“只读查看 · alice”。`),
    ).toBeVisible();
    expect(sent.viewings).toEqual([
      {
        path: "/api/v1/users/user%3Aalice/viewing",
        body: { password: "owner password 1", reason: "Alice 请求找回照片", scope: viewed.scope },
      },
    ]);
  });

  it.each([
    {
      action: "禁用账号…",
      button: "禁用账号",
      title: "禁用 alice",
      warns: /将无法登录网页和 SMB 共享/,
      toast: "已禁用 alice。",
      sent: { disabled: ["/api/v1/users/user%3Aalice/disable"] },
      before: alice,
      after: disabled,
    },
    {
      action: "重新启用…",
      button: "重新启用",
      title: "重新启用 alice",
      warns: /可以用原来的密码登录/,
      toast: "已重新启用 alice。",
      sent: { enabled: ["/api/v1/users/user%3Aalice/enable"] },
      before: disabled,
      after: alice,
    },
    {
      action: "撤销删除…",
      button: "撤销删除",
      title: "撤销删除 alice",
      warns: /账号不再删除，仍为禁用/,
      toast: "已撤销删除 alice，账号仍为禁用。",
      sent: { cancelled: ["/api/v1/users/user%3Aalice/deletion"] },
      before: waiting,
      after: disabled,
    },
  ])("asks before $button", async ({ action, button, title, warns, toast, before, after, ...expected }) => {
    const { sent, users } = open(owner, before);
    const nothing = structuredClone(sent);
    await choose("alice", action);
    expect(screen.getByText(warns)).toBeVisible();
    await press("取消");
    expect(screen.queryByRole("dialog")).toBeNull();
    await choose("alice", action);
    expect(sent).toEqual(nothing);
    users[1] = after;
    await userEvent.click(form(title).getByRole("button", { name: button }));
    expect(await screen.findByText(toast)).toBeVisible();
    await waitFor(() => expect(row("alice")).toBe(after.status === "active" ? "alice成员" : "alice成员已禁用"));
    expect(sent).toEqual({ ...nothing, ...expected.sent });
  });

  // Radix's radio group sizes the input it keeps in a form with
  // ResizeObserver, which jsdom lacks.
  const stubResizeObserver = () =>
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  async function deleteAlice() {
    await choose("alice", "删除账号…");
    expect(screen.getByText("放进你个人空间的“alice 的文件”文件夹")).toBeVisible();
    await userEvent.click(
      within(screen.getByRole("group", { name: "私有图库" })).getByRole("radio", { name: "一并删除" }),
    );
    expect(screen.getByText("连同图库回收站一起删除")).toBeVisible();
    await fill("你的密码", "owner password 1");
    await press("删除账号");
  }

  it("deletes a disabled member in a month, with what becomes of their files", async () => {
    stubResizeObserver();
    const { sent } = open(owner, disabled);
    await screen.findByText("2 个");
    readsAnswer(() => HttpResponse.error());
    await deleteAlice();
    expect(await screen.findByText("alice 将于12月16日删除，在此之前可以撤销。")).toBeVisible();
    expect(sent.deletions).toEqual([
      {
        path: "/api/v1/users/user%3Aalice/deletion",
        body: { password: "owner password 1", personalSpace: "transfer", library: "delete" },
      },
    ]);
    // The list could not be read again: the row shows what was confirmed.
    expect(await screen.findByText(networkError)).toBeVisible();
    expect(await actionsOn("alice")).toContain("撤销删除…");
  });

  it.each([
    ["another account", { ...waiting, id: "user:other" }],
    ["another plan for the files", { ...waiting, deletion: { ...deletion, personalSpace: "delete" } }],
    ["another plan for the photos", { ...waiting, deletion: { ...deletion, library: "transfer" } }],
    ["half an account", { id: alice.id }],
  ])("does not claim a deletion the server confirms with %s", async (_, answer) => {
    stubResizeObserver();
    open(owner, disabled);
    server.use(http.untyped.put("/api/v1/users/:userId/deletion", () => HttpResponse.json(answer)));
    await deleteAlice();
    expect(await screen.findByText("未能核对删除计划。请勿重复提交，可重新读取账号清单确认。")).toBeVisible();
    expect(screen.queryByText(/将于/)).toBeNull();
    expect(row("alice")).toBe("alice成员已禁用");
  });
});

describe("a change to the accounts", () => {
  it.each([
    ["fails", () => HttpResponse.error(), networkError],
    ["breaks the contract", () => HttpResponse.json({ items: [owner, { ...alice, status: 3 }] }), incomplete],
    ["lists one account twice", () => HttpResponse.json({ items: [alice, { ...alice, username: "x" }] }), incomplete],
  ])("shows although the list then %s", async (_, answer, error) => {
    open(owner, waiting);
    await screen.findByText("2 个");
    readsAnswer(answer);
    await choose("alice", "撤销删除…");
    await press("撤销删除");
    expect(await screen.findByText("已撤销删除 alice，账号仍为禁用。")).toBeVisible();
    expect(await screen.findByText(error)).toBeVisible();
    expect(await actionsOn("alice")).toContain("重新启用…");
    await addCarol();
    expect(await screen.findByText("已添加成员 carol。")).toBeVisible();
    expect(await screen.findByText("3 个")).toBeVisible();
    expect(hasRow("carol")).toBe(true);
  });

  it.each([
    ["no answer", () => HttpResponse.error(), networkError],
    ["another status", () => HttpResponse.json(carol, { status: 202 }), incomplete],
  ])("keeps its form and claims nothing after %s", async (_, answer, error) => {
    open(owner, waiting);
    server.use(
      http.untyped.post("/api/v1/users", answer),
      http.untyped.delete("/api/v1/users/:userId/deletion", answer),
    );
    await addCarol();
    expect(await form("添加成员").findByText(error)).toBeVisible();
    await press("取消");
    await choose("alice", "撤销删除…");
    await press("撤销删除");
    expect(await form("撤销删除 alice").findByText(error)).toBeVisible();
    expect(screen.queryByText(/^已/)).toBeNull();
    expect(hasRow("carol")).toBe(false);
    expect(row("alice")).toBe("alice成员待删除 · 12月16日删除");
  });

  it.each([
    ["nothing", {}],
    ["only a name", { username: "carol" }],
    ["an administrator", { ...carol, role: "admin" }],
    ["an account to be deleted", { ...carol, deletion }],
    ["an account of another member", { ...carol, id: alice.id }],
  ])("asks to check the list when a new member is confirmed as %s", async (_, answer) => {
    const { users } = open(owner, alice);
    await screen.findByText("2 个");
    users.push(carol);
    server.use(http.untyped.post("/api/v1/users", () => HttpResponse.json(answer, { status: 201 })));
    await addCarol();
    expect(
      await screen.findByText("收到服务回执，但未能核对成员是否已添加。请勿重复提交，可重新读取账号清单确认。"),
    ).toBeVisible();
    expect(screen.queryByRole("form")).toBeNull();
    // What the server lists is what counts.
    expect(await screen.findByText("3 个")).toBeVisible();
    expect(row("carol")).toBe("carol成员");
  });
});

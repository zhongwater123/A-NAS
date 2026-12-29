import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { FileEntry, MemberShareJob } from "../api.generated";
import {
  entry,
  type FilesOptions,
  filesHandlers,
  fileWrites,
  folder,
  ownSpace,
  sharedSpace,
  space,
} from "../test/handlers/files";
import {
  memberShare,
  message,
  readCursors,
  recipient,
  type SharesOptions,
  saveJob,
  shareCreations,
  shareSaves,
  sharesHandlers,
} from "../test/handlers/shares";
import { apiError, http, pathOf, server } from "../test/server";
import { fixToday, TODAY } from "../test/today";
import { kindOf } from "./parts";
import { SaveDialog } from "./SaveDialog";
import { SharesPanel } from "./SharesPanel";
import { SharesProvider, useShares } from "./SharesProvider";

fixToday();
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

const at = (hours: number) => new Date(TODAY.getTime() + hours * 3_600_000).toISOString();
const ming = { id: "bob", username: "bob", nickname: "小明" };
const hong = { id: "carol", username: "carol", nickname: "小红" };
const file = (path: string, size = 2) => ({ id: `e:${path}`, path, isDir: false, size });
const dir = (path: string) => ({ id: `e:${path}`, path, isDir: true, size: 0 });
const inbox = folder("收件箱", { spaceId: ownSpace.id });

const lost = () => HttpResponse.error();
const refused = (status: number, code: string) => () => HttpResponse.json(apiError(code), { status });

type Write = [path: string, body?: Record<string, unknown>];

// serve answers the shares, and the spaces to save in. It returns what the
// window then writes, without the receipts of what was seen: each request's
// path and body. answers replies to the first writes; the others are accepted.
function serve(options: SharesOptions & FilesOptions & { answers?: Array<() => Response> } = {}) {
  const writes: Write[] = [];
  const { answers = [], jobs = [], sent = [] } = options;
  server.use(
    http.untyped.post("/api/v1/*", async ({ request }) => {
      const path = decodeURIComponent(pathOf(request)).replace("/api/v1/", "");
      if (/\/(view|read)$/.test(path)) return undefined;
      const body = await request.clone().text();
      writes.push(body ? [path, JSON.parse(body)] : [path]);
      return answers.shift()?.();
    }),
    http.post("/api/v1/shares/{shareId}/revoke", ({ params, response }) => {
      for (const share of sent) if (share.id === params.shareId) share.status = "revoked";
      return response(204).empty();
    }),
    ...filesHandlers({ spaces: [ownSpace, sharedSpace], ...options }),
    ...fileWrites().handlers,
    ...sharesHandlers({ ...options, jobs }),
    readCursors().handler,
    shareCreations().handler,
    shareSaves(jobs).handler,
  );
  return writes;
}

function Launcher({ files }: { files: FileEntry[] }) {
  const { compose } = useShares();
  return <button onClick={() => compose(files)}>分享文件</button>;
}

interface DeskProps {
  userId?: string;
  // What the button of the desk shares.
  files?: FileEntry[];
  open?: boolean;
  onShowInFiles?: () => void;
}
// Desk has the share window of bob, or of userId, in front.
function Desk({ userId = "bob", files = [entry("计划.txt")], open = true, onShowInFiles }: DeskProps) {
  return (
    <SharesProvider userId={userId} active onOpen={() => undefined}>
      <Launcher files={files} />
      {open && <SharesPanel onShowInFiles={onShowInFiles} />}
    </SharesProvider>
  );
}

// press clicks the button of that name.
async function press(name: string | RegExp, inside: HTMLElement = document.body) {
  await userEvent.click(await within(inside).findByRole("button", { name }));
}
const check = async (name: string, inside: HTMLElement) =>
  userEvent.click(await within(inside).findByRole("checkbox", { name }));
const texts = (role: string, inside: HTMLElement) =>
  within(inside)
    .queryAllByRole(role)
    .map((element) => element.textContent);
const list = () => screen.getByRole("navigation", { name: "分享列表" });
const files = () => screen.getByRole("region", { name: "分享内容" });

// compose opens the send dialog of alice.
async function compose(props: DeskProps = {}) {
  render(<Desk userId="alice" {...props} />);
  await press("分享文件");
  return screen.findByRole("dialog", { name: "分享给成员" });
}
// openShare opens the share of that name among those userId received, or those alice sent.
async function openShare(name: string, props: DeskProps = {}) {
  const view = render(<Desk {...props} />);
  if (props.userId === "alice") await press("我发出的分享");
  await press(new RegExp(name), list());
  await screen.findByRole("region", { name: "分享内容" });
  return view;
}

describe("sending", () => {
  it("sends the chosen files to the chosen members with a note, once, and shows the share", async () => {
    const preparing = memberShare({ status: "preparing", entries: [], preparedBytes: 2048 });
    const writes = serve({ members: [ming, hong], sent: [preparing] });
    const form = await compose({ files: [entry("计划.txt"), entry("草稿.txt")] });
    await check("小红", form);
    await check("小明", form);
    await userEvent.type(within(form).getByRole("textbox", { name: "留言" }), "你好{Enter}请看");
    // The second of two quick clicks, before the button is disabled, sends nothing.
    const button = within(form).getByRole("button", { name: "发送分享" });
    act(() => {
      button.click();
      button.click();
    });
    expect(await screen.findByText("正在准备文件副本 · 已复制 2.0 KiB")).toBeVisible();
    expect(form).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "我发出的分享", pressed: true })).toBeVisible();
    expect(writes).toEqual([
      [
        "shares",
        {
          requestId: expect.any(String),
          sourceIds: ["file:计划.txt", "file:草稿.txt"],
          recipientIds: ["carol", "bob"],
          message: "你好\n请看",
        },
      ],
    ]);
  });

  it.each([
    { files: [entry("计划.txt")], says: "计划.txt1 个文件 · 12 B" },
    { files: [folder("资料"), entry("计划.txt")], says: "资料 等 2 项1 个文件夹 · 1 个文件资料计划.txt" },
    {
      files: Array.from("12345678", (name) => entry(name)),
      says: "1 等 8 项8 个文件 · 96 B123456还有 2 项",
    },
  ])("names what is shared: $says", async ({ files, says }) => {
    serve();
    const form = await compose({ files });
    expect(within(form).getByRole("region", { name: "分享内容" })).toHaveTextContent(says);
  });

  it("finds members by nickname or account and keeps those already chosen", async () => {
    const writes = serve({ members: [ming, hong] });
    const form = await compose();
    const search = within(form).getByRole("searchbox", { name: "搜索成员" });
    const chosen = () => within(form).queryAllByRole("button", { name: /^取消选择/ });
    await press("全选", form);
    expect(within(form).getByText("已选 2 人")).toBeVisible();
    await press("取消全选", form);
    expect(within(form).getByRole("button", { name: "发送分享" })).toBeDisabled();

    await userEvent.type(search, "小明");
    await check("小明", form);
    await userEvent.clear(search);
    await userEvent.type(search, "CAROL");
    expect(within(form).queryByRole("checkbox", { name: "小明" })).toBeNull();
    await check("小红", form);
    expect(chosen().map((tag) => tag.getAttribute("aria-label"))).toEqual(["取消选择 小明", "取消选择 小红"]);
    await press("取消选择 小红", form);
    expect(chosen()[0]).toHaveFocus();
    await userEvent.type(search, "x");
    expect(within(form).getByText("没有找到匹配的成员")).toBeVisible();
    await press("发送分享", form);
    await waitFor(() => expect(writes.map(([, body]) => body?.recipientIds)).toEqual([["bob"]]));
  });

  it("says that the members could not be read, and reads them again", async () => {
    serve();
    server.use(http.untyped.get("/api/v1/shares/members", refused(503, "shares_unavailable"), { once: true }));
    const form = await compose();
    expect(await within(form).findByRole("alert")).toHaveTextContent("分享服务暂不可用，请稍后重试");
    await press("重新加载", form);
    expect(await within(form).findByText("这台 NAS 还没有其他成员")).toBeVisible();
  });

  // sending presses 发送分享 in form with a note, and expects what is said of it.
  const sending = (form: HTMLElement) => async (note: string, says: string) => {
    const field = within(form).getByRole("textbox", { name: "留言" });
    await userEvent.clear(field);
    await userEvent.type(field, note);
    await press("发送分享", form);
    expect(await within(form).findByRole("alert")).toHaveTextContent(says);
  };

  it("sends the same again under its key after a lost answer, and anything else under another", async () => {
    const answers = [lost, refused(400, "invalid_share_request"), refused(429, "share_busy"), lost];
    const writes = serve({ members: [ming, hong], answers });
    const form = await compose();
    const send = sending(form);
    await check("小明", form);
    await send("请看", "网络连接中断，请检查网络后重试");
    await send("请看！", "请求无效，请刷新后重试");
    await check("小红", form);
    await send("请看", "正在处理的分享任务较多，请稍后重试");
    await press("取消选择 小红", form);
    await send("请看", "网络连接中断，请检查网络后重试");
    await press("发送分享", form);
    await waitFor(() => expect(form).not.toBeInTheDocument());
    const [first, note, members, ...again] = writes;
    expect(again).toEqual([first, first]);
    expect(new Set([first, note, members].map(([, body]) => body?.requestId)).size).toBe(3);
  });

  it("sends nothing new while sixteen sends are unanswered, only those again", async () => {
    const answers = [refused(400, "invalid_share_request"), ...Array.from({ length: 16 }, () => lost)];
    const writes = serve({ members: [ming], answers });
    const form = await compose();
    const send = sending(form);
    await check("小明", form);
    for (let version = 0; version <= 16; version++) await send(`${version}`, version ? "网络连接中断" : "请求无效");
    await send("17", "本次分享内容未发送。已有多次提交结果未确认，仍可按原内容重试；请先核对已有分享。");
    expect(writes).toHaveLength(17);
    await userEvent.type(within(form).getByRole("textbox", { name: "留言" }), "{Backspace}");
    await press("发送分享", form);
    await waitFor(() => expect(form).not.toBeInTheDocument());
    expect(writes[17]).toEqual(writes[1]);
  });

  it("puts an emoji in place of the selected words and offers it again", async () => {
    const writes = serve({ members: [ming] });
    const form = await compose();
    await check("小明", form);
    const note = within(form).getByRole<HTMLTextAreaElement>("textbox", { name: "留言" });
    await userEvent.type(note, "你好世界", { initialSelectionStart: 0 });
    note.setSelectionRange(2, 4);
    await press("选择表情", form);
    const picker = within(form).getByRole("dialog", { name: "表情" });
    // Enter in the search sends nothing.
    await userEvent.type(within(picker).getByRole("searchbox", { name: "搜索表情" }), "庆祝{Enter}");
    await press("🎉", picker);
    expect(note).toHaveValue("你好🎉");
    expect(note.selectionStart).toBe(4);
    // Escape closes the picker alone.
    await userEvent.keyboard("{Escape}");
    expect(picker).not.toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "选择表情" })).toHaveFocus();

    await press("选择表情", form);
    await press("动物自然", form);
    expect(within(form).getByRole("button", { name: "🐱" })).toBeVisible();
    await press("最近使用", form);
    expect(texts("button", within(form).getByRole("group", { name: "最近使用" }))).toEqual(["🎉"]);
    expect(writes).toEqual([]);
  });

  it("keeps the focus inside until Escape closes it", async () => {
    const writes = serve({ members: [ming] });
    const form = await compose();
    await check("小明", form);
    within(form).getByRole("button", { name: "关闭分享" }).focus();
    await userEvent.tab({ shift: true });
    expect(within(form).getByRole("button", { name: "发送分享" })).toHaveFocus();
    await userEvent.tab();
    expect(within(form).getByRole("button", { name: "关闭分享" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(form).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "分享文件" })).toHaveFocus();
    expect(writes).toEqual([]);
  });
});

describe("the lists", () => {
  const seen = recipient("bob", { viewedAt: at(-1), lastMessage: 0 });
  const shared = (change: Parameters<typeof memberShare>[0]) => memberShare({ createdAt: at(-72), ...change });

  it.each([
    {
      page: "收到的分享",
      userId: "bob",
      shares: [
        shared({ createdAt: at(-1) }),
        shared({ createdAt: at(-24), expiresAt: at(60), recipients: [seen] }),
        shared({ createdAt: at(-96), expiresAt: at(4.5), recipients: [{ ...seen, lastMessage: 1 }] }),
        shared({ expiresAt: at(0.5), recipients: [seen] }),
        shared({ expiresAt: at(-1), recipients: [seen], entries: [dir("资料"), file("资料/a"), file("b")] }),
        shared({ status: "revoked", recipients: [seen] }),
      ],
      rows: [
        "AAlice11:00计划.txt新分享未读",
        "AAlice昨天计划.txt还剩 3 天",
        "AAlice10月8日计划.txt5 小时后到期未读",
        "AAlice10月9日计划.txt1 小时内到期",
        "AAlice10月9日资料 等 2 项已到期",
        "AAlice10月9日计划.txt已撤回",
      ],
    },
    {
      page: "我发出的分享",
      userId: "alice",
      shares: [
        shared({ status: "preparing", entries: [] }),
        shared({ status: "failed", entries: [] }),
        shared({ recipients: [{ ...seen, lastMessage: 2, senderReadThrough: 1 }] }),
        shared({ recipients: [seen, recipient("carol", { saved: true, savedFiles: 2 }), recipient("dan")] }),
      ],
      rows: [
        "B给 bob10月9日正在准备文件…正在准备副本…未读",
        "B给 bob10月9日没有发出的分享未能发出未读",
        "B给 bob10月9日计划.txt已查看未读",
        "BCD给 bob、carol 等 3 人10月9日计划.txt1/3 人已查看 · 1 人已保存未读",
      ],
    },
  ])("says of each share under $page with whom, when and how it stands", async ({ page, userId, shares, rows }) => {
    const items = shares.map((share, index) => ({ ...share, id: `s${index}` }));
    serve(userId === "bob" ? { received: items } : { sent: items });
    render(<Desk userId={userId} />);
    await press(page);
    await within(list()).findAllByRole("button");
    expect(texts("button", list())).toEqual(rows);
  });

  it("finds shares by file or member", async () => {
    const dan = memberShare({ id: "s2", sender: { id: "dan", username: "Dan" }, entries: [file("照片.jpg")] });
    serve({ received: [memberShare(), dan] });
    render(<Desk />);
    const search = screen.getByRole("searchbox", { name: "搜索分享" });
    const found = () => texts("button", list()).map((row) => /计划|照片/.exec(row!)?.[0]);
    await within(list()).findAllByRole("button");
    await userEvent.type(search, "计划");
    expect(found()).toEqual(["计划"]);
    await press("清除搜索");
    await userEvent.type(search, "DAN");
    expect(found()).toEqual(["照片"]);
    await userEvent.type(search, "x");
    expect(within(list()).getByText("没有匹配的分享")).toBeVisible();
  });

  it("shows one pane at a time in a narrow window, with the last message above the files", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(500);
    serve({ received: [memberShare()], messages: () => [message(1, "请看第二页")] });
    await openShare("计划.txt");
    const chat = () => screen.queryByRole("complementary", { name: "私聊" });
    const pane = () => screen.queryByRole("navigation", { name: "分享列表" });
    expect(chat()).toBeNull();
    expect(pane()).toBeNull();
    expect(await screen.findByRole("button", { name: "打开私聊" })).toHaveTextContent("请看第二页");
    await press("打开私聊");
    expect(chat()).toBeVisible();
    await press("收起私聊");
    expect(chat()).toBeNull();
    expect(screen.getByRole("button", { name: "私聊" })).toHaveFocus();
    await press("返回分享列表");
    expect(pane()).toBeVisible();
  });
});

describe("a share", () => {
  it("tells the kind of a file by its name", () => {
    const names = "a.HEIC b.mkv c.flac d.pdf e.xlsx f.pptx g.docx h.md i.zip j.exe k".split(" ");
    expect(names.map((name) => kindOf(name, false).label).join()).toBe(
      "图片,视频,音频,PDF,表格,演示文稿,文档,文本,压缩包,EXE 文件,文件",
    );
  });

  it("lists the files with their kind, folders first, and moves through the folders", async () => {
    const names = ["第10集.mp4", "第2集.mkv", "照片/海边.jpg"];
    const entries = [...names.map((name) => file(name, 2048)), dir("照片"), dir("照片/空")];
    serve({ received: [memberShare({ entries })] });
    await openShare("第10集.mp4");
    const rows = () => texts("listitem", files());
    expect(rows()).toEqual(["照片文件夹—", "第2集.mkv视频2.0 KiB", "第10集.mp4视频2.0 KiB"]);
    await press("照片", files());
    expect(rows()).toEqual(["空文件夹—", "海边.jpg图片2.0 KiB"]);
    await userEvent.type(within(files()).getByRole("searchbox", { name: "搜索分享文件" }), "山");
    expect(within(files()).getByText("没有匹配“山”的文件")).toBeVisible();
    await press("清除搜索", files());
    await press("空", files());
    expect(within(files()).getByText("文件夹为空")).toBeVisible();
    await press("照片", files());
    expect(rows()).toHaveLength(2);
    await press("全部文件", files());
    expect(rows()).toHaveLength(3);
  });

  it.each([
    { state: { status: "preparing" as const }, says: "正在准备文件副本 · 已复制 2 B", canRevoke: true },
    { state: { status: "failed" as const }, says: "副本准备失败", canRevoke: false },
    {
      state: { status: "failed" as const, error: "invalid or changed source content" },
      says: "准备期间源文件有变化，请停止修改后重新分享",
      canRevoke: false,
    },
    { state: { status: "revoked" as const }, says: "你已撤回这次分享", canRevoke: false },
    { state: { expiresAt: at(-1) }, says: "已于 今天 11:00 到期", canRevoke: true },
  ])("tells the sender: $says", async ({ state, says, canRevoke }) => {
    serve({ sent: [memberShare(state)] });
    await openShare("计划.txt", { userId: "alice" });
    expect(screen.getByText(says)).toBeVisible();
    expect(screen.queryAllByRole("button", { name: "撤回" })).toHaveLength(canRevoke ? 1 : 0);
  });

  it.each([
    { state: { status: "revoked" as const }, says: "Alice 已撤回这次分享" },
    {
      state: { status: "revoked" as const, error: "Sender account is unavailable" },
      says: "分享者的账号已停用",
    },
    { state: { expiresAt: at(-1) }, says: "已于 今天 11:00 到期" },
  ])("leaves a recipient the names and messages only: $says", async ({ state, says }) => {
    serve({ received: [memberShare(state)], messages: () => [message(1, "请看")] });
    await openShare("计划.txt");
    expect(screen.getByText(says)).toBeVisible();
    expect(within(files()).getByRole("button", { name: "计划.txt" })).toBeDisabled();
    expect(within(files()).queryByRole("button", { name: "保存 计划.txt" })).toBeNull();
    expect(screen.getByRole("button", { name: "保存全部" })).toBeDisabled();
    expect(await screen.findByText("请看")).toBeVisible();
    expect(screen.getByText("分享已结束，不能再回复")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "回复" })).toBeNull();
  });

  it("shows the sender how far each member got, and each one's own conversation", async () => {
    const recipients = [
      recipient("bob"),
      recipient("carol", { viewedAt: at(-1), senderReadThrough: 1 }),
      recipient("dan", { saved: true, savedFiles: 1, senderReadThrough: 1 }),
      recipient("erin", { saved: true, savedFiles: 1, saveUncertain: true, senderReadThrough: 1 }),
      recipient("fay", { saveUncertain: true, senderReadThrough: 1 }),
    ];
    serve({ sent: [memberShare({ recipients })], messages: (id) => [message(1, `${id} 的话`, { id, username: id })] });
    await openShare("计划.txt", { userId: "alice" });
    expect(texts("button", screen.getByRole("group", { name: "接收者" }))).toEqual([
      "B有新消息bob未查看",
      "Ccarol已查看",
      "Ddan已保存 1 个文件",
      "Eerin已保存 1 个文件，另有结果待确认",
      "Ffay保存结果待确认",
    ]);
    const said = () => within(screen.getByRole("log")).getAllByText(/的话$/);
    expect(await screen.findByText("bob 的话")).toBeVisible();
    await press("与 dan 私聊");
    expect(await screen.findByText("dan 的话")).toBeVisible();
    expect(said().map(({ textContent }) => textContent)).toEqual(["dan 的话"]);
    await press("carol", screen.getByRole("complementary", { name: "私聊" }));
    expect(await screen.findByText("carol 的话")).toBeVisible();
    expect(said().map(({ textContent }) => textContent)).toEqual(["carol 的话"]);
  });

  it("asks before a share is taken back, and Enter or Escape keeps it", async () => {
    const writes = serve({ sent: [memberShare()] });
    await openShare("计划.txt", { userId: "alice" });
    for (const key of ["{Enter}", "{Escape}"]) {
      await press("撤回");
      const dialog = screen.getByRole("alertdialog", { name: "撤回这次分享？" });
      expect(dialog).toHaveAccessibleDescription(/^bob 将不能继续预览、保存或回复/);
      expect(within(dialog).getByRole("button", { name: "取消" })).toHaveFocus();
      await userEvent.keyboard(key);
      expect(dialog).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "撤回" })).toHaveFocus();
    }
    expect(writes).toEqual([]);
  });

  it("takes a share back, and says when that failed", async () => {
    const writes = serve({ sent: [memberShare()], answers: [refused(503, "shares_unavailable")] });
    await openShare("计划.txt", { userId: "alice" });
    await press("撤回");
    await press("确认撤回");
    expect(await screen.findByText("分享服务暂不可用，请稍后重试")).toBeVisible();
    await press("取消", screen.getByRole("alertdialog"));
    expect(screen.queryByText("分享服务暂不可用，请稍后重试")).toBeNull();
    await press("撤回");
    await press("确认撤回");
    expect(await screen.findByText("你已撤回这次分享")).toBeVisible();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(writes).toEqual([["shares/s1/revoke"], ["shares/s1/revoke"]]);
  });
});

describe("the preview", () => {
  const viewer = () => screen.getByRole("dialog", { name: /^预览/ });

  it("shows each file as the browser can, and steps through the folder", async () => {
    const entries = ["1.jpg", "2.heic", "3.pdf", "4.mp4", "5.mp3", "6.zip"].map((name) => file(name));
    serve({ received: [memberShare({ entries: [...entries, dir("照片"), file("照片/海边.jpg")] })] });
    await openShare("1.jpg");
    await press("1.jpg", files());
    const shown = () => {
      const media = viewer().querySelector("img, iframe, video, audio");
      const name = viewer().getAttribute("aria-label");
      return media ? `${name} ${media.tagName} ${decodeURIComponent(media.getAttribute("src")!)}` : name;
    };
    const steps = [shown()];
    for (let step = 1; step < 6; step++) {
      await userEvent.keyboard("{ArrowRight}");
      steps.push(shown());
    }
    expect(steps).toEqual([
      "预览 1.jpg IMG /api/v1/shares/s1/entries/e:1.jpg/content",
      "预览 2.heic IMG /api/v1/shares/s1/entries/e:2.heic/preview",
      "预览 3.pdf IFRAME /api/v1/shares/s1/entries/e:3.pdf/content",
      "预览 4.mp4 VIDEO /api/v1/shares/s1/entries/e:4.mp4/content",
      "预览 5.mp3 AUDIO /api/v1/shares/s1/entries/e:5.mp3/content",
      "预览 6.zip",
    ]);
    expect(viewer()).toHaveTextContent("压缩包 · 2 B · 这种格式不能在浏览器中预览，保存后用其他应用打开。");
    await press("下一个");
    expect(shown()).toBe(steps[0]);
    await press("上一个");
    expect(shown()).toBe(steps[5]);

    await userEvent.click(within(viewer()).getAllByRole("button", { name: "保存" })[0]);
    expect(await screen.findByRole("dialog", { name: "保存到我的空间" })).toHaveTextContent("6.zip");
    expect(screen.queryByRole("dialog", { name: /^预览/ })).toBeNull();
  });

  it.each(["第一行\n第二行", ""])("reads the start of a text file: %j", async (text) => {
    serve({ received: [memberShare()] });
    const ranges: Array<string | null> = [];
    server.use(
      // The contract sends content as application/octet-stream, which the typed
      // helpers only answer as JSON or text media types.
      http.get("/api/v1/shares/{shareId}/entries/{entryId}/content", ({ request, response }) => {
        ranges.push(`${pathOf(request)} ${request.headers.get("Range")}`);
        return response.untyped(new Response(text));
      }),
    );
    await openShare("计划.txt");
    await press("计划.txt", files());
    await waitFor(() => expect(viewer().querySelector("pre")?.textContent).toBe(text));
    expect(ranges).toEqual(["/api/v1/shares/s1/entries/e1/content bytes=0-262143"]);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("says why a file cannot be read", async () => {
    serve({ received: [memberShare()] });
    server.use(http.untyped.get("/api/v1/shares/s1/entries/e1/content", refused(409, "share_inactive")));
    await openShare("计划.txt");
    await press("计划.txt", files());
    expect(await within(viewer()).findByRole("alert")).toHaveTextContent("无法预览分享已到期或已撤回");
  });
});

describe("saving", () => {
  const saver = () => screen.findByRole("dialog", { name: "保存到我的空间" });
  // saveHere saves in the folder on show once it has been read.
  async function saveHere(picker: HTMLElement) {
    const save = within(picker).getByRole("button", { name: "保存到此文件夹" });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);
  }

  it("saves the whole share in a folder, and leads there after other shares and a closed window", async () => {
    const jobs: MemberShareJob[] = [];
    const entries = [dir("资料"), dir("资料/照片"), file("资料/照片/海边.jpg"), dir("资料/空"), file("说明.txt")];
    const other = memberShare({ id: "s2", entries: [file("便条.txt")] });
    // The NAS lists the folders it makes too; the photo's alone are not counted.
    const made = entries.filter((_, index) => index !== 3).map(({ id }) => id);
    const done = saveJob({ status: "completed", bytesDone: 2, entryIds: made, completedIds: made });
    const accept = () => {
      jobs.push(done);
      return HttpResponse.json(done, { status: 202 });
    };
    const spaces = [space("readonly", { name: "只读", writable: false }), ownSpace, sharedSpace];
    const received = [memberShare({ entries }), other];
    const writes = serve({ received, jobs, spaces, entries: [inbox], answers: [accept] });
    const onShowInFiles = vi.fn();
    const view = await openShare("资料 等 2 项", { onShowInFiles });
    await press("保存全部");
    const picker = await saver();
    expect(texts("button", within(picker).getByRole("navigation", { name: "目标空间" }))).toEqual([
      "个人空间",
      "共享空间",
    ]);
    await press("收件箱", picker);
    await saveHere(picker);
    const saved = async () => {
      const job = await within(files()).findByLabelText("保存任务");
      await waitFor(() => expect(job).toHaveTextContent("已保存 到 个人空间 / 收件箱2 个文件 · 2 B"));
    };
    await saved();
    expect(picker).not.toBeInTheDocument();
    expect(writes).toEqual([
      [
        "shares/s1/save",
        {
          requestId: expect.any(String),
          entryIds: ["e:资料", "e:说明.txt"],
          target: { rootId: ownSpace.id, parentId: inbox.id },
        },
      ],
    ]);

    await press(/便条.txt/, list());
    expect(await within(files()).findByRole("button", { name: "便条.txt" })).toBeVisible();
    view.rerender(<Desk open={false} />);
    view.rerender(<Desk onShowInFiles={onShowInFiles} />);
    await press(/资料 等 2 项/, list());
    await saved();
    await press("在文件管理中显示");
    expect(onShowInFiles.mock.calls).toEqual([
      [{ spaceId: ownSpace.id, spaceKind: "private", folders: [{ id: inbox.id, name: "收件箱" }] }],
    ]);
  });

  it("saves what was selected in several folders, counting each file once", async () => {
    const entries = [
      dir("资料"),
      dir("资料/子目录"),
      file("资料/子目录/计划.txt", 11),
      file("资料/另一个.txt", 19),
      dir("资料副本"),
      file("资料副本/不保存.txt", 99),
      dir("空目录"),
    ];
    const writes = serve({ received: [memberShare({ entries })] });
    await openShare("资料 等 3 项");
    await check("选择 空目录", files());
    await press("资料", files());
    // The button of a row is for that file alone, whatever is selected.
    await press("保存 另一个.txt", files());
    expect(within(await saver()).getByText("另一个.txt")).toBeVisible();
    await press("取消", await saver());
    await press("子目录", files());
    await check("选择 计划.txt", files());
    await press("资料", files());
    await check("选择 子目录", files());
    await press("全部文件", files());
    await check("选择 资料", files());
    await press("保存所选 4 项");
    const picker = await saver();
    expect(within(picker).getByText("资料 等 4 项")).toBeVisible();
    expect(within(picker).getByText("30 B")).toBeVisible();
    await saveHere(picker);
    expect(await screen.findByRole("button", { name: "保存全部" })).toBeEnabled();
    const entryIds = ["e:空目录", "e:资料/子目录/计划.txt", "e:资料/子目录", "e:资料"];
    const target = { rootId: ownSpace.id, parentId: "" };
    expect(writes).toEqual([["shares/s1/save", { requestId: expect.any(String), entryIds, target }]]);
  });

  it("selects a whole folder, and nothing of it again", async () => {
    serve({ received: [memberShare({ entries: [dir("资料"), file("资料/a"), file("b")] })] });
    await openShare("资料 等 2 项");
    await check("全选当前文件夹", files());
    expect(screen.getByRole("button", { name: "保存所选 2 项" })).toBeVisible();
    await press("资料", files());
    await check("全选当前文件夹", files());
    expect(screen.getByRole("button", { name: "保存所选 3 项" })).toBeVisible();
    await check("全选当前文件夹", files());
    expect(within(files()).getByText("已选 2 项")).toBeVisible();
    await press("清除选择", files());
    expect(screen.getByRole("button", { name: "保存全部" })).toBeVisible();
  });

  it("tells how each save went, the latest first", async () => {
    const entries = [dir("资料"), dir("资料/空"), file("资料/计划.txt")];
    const [folderId, emptyId, fileId] = entries.map(({ id }) => id);
    const both = [folderId, fileId];
    const empty = [folderId, emptyId];
    const jobs = [
      saveJob({ entryIds: both, completedIds: [folderId] }),
      saveJob({ status: "completed", bytesTotal: 0, entryIds: empty, completedIds: empty }),
      saveJob({ status: "failed", error: "permission denied", entryIds: both }),
      saveJob({ status: "cancelled", error: "share withdrawn", entryIds: both }),
      saveJob({ status: "interrupted", error: "Save interrupted by service restart; complete", entryIds: both }),
    ].map((job, index) => ({ ...job, id: `job${index}` }));
    serve({ received: [memberShare({ entries })], jobs });
    await openShare("资料", { onShowInFiles: () => undefined });
    const row = await screen.findByLabelText("保存任务");
    // Without a place: this page did not start the save.
    expect(row).toHaveTextContent(/^正在保存1 B \/ 2 B · 0\/1 个文件保存记录 5$/);
    expect(within(row).getByRole("progressbar", { name: "保存进度" })).toHaveAttribute("value", "1");
    await press("保存记录 5");
    expect(texts("listitem", row)).toEqual([
      "正在保存0 个文件",
      "已保存1 个文件夹",
      "保存失败0 个文件 · 没有相应文件或文件夹的权限",
      "已停止0 个文件 · 分享已撤回，任务停止",
      "保存中断0 个文件 · 服务重启，保存中断；已经完成的文件会保留",
    ]);
  });

  // choosePlace shows the dialog that saves 计划.txt.
  function choosePlace() {
    const done = { onClose: vi.fn(), onSaved: vi.fn() };
    render(<SaveDialog share={memberShare()} entryIds={["e1"]} {...done} />);
    return { ...done, picker: screen.getByRole("dialog", { name: "保存到我的空间" }) };
  }
  const nowhere = "没有可以写入的个人空间或共享文件夹";
  const unreadable = "数据卷当前不可用，请检查存储状态后重试";

  it("does not take spaces that could not be read for none to save in", async () => {
    const viewing = { grantId: "g1", expiresAt: at(1) };
    const writes = serve({ spaces: [space("a", { writable: false }), space("b", { viewing })] });
    server.use(http.untyped.get("/api/v1/spaces", refused(503, "volume_unavailable"), { once: true }));
    const { picker, onClose } = choosePlace();
    expect(await within(picker).findByRole("alert")).toHaveTextContent(unreadable);
    expect(within(picker).queryByText(nowhere)).toBeNull();
    await press("重试读取目标空间", picker);
    expect(await within(picker).findByText(nowhere)).toBeVisible();
    expect(within(picker).getByRole("button", { name: "保存到此文件夹" })).toBeDisabled();
    expect(within(picker).getByRole("button", { name: "新建文件夹" })).toBeDisabled();
    await press("取消", picker);
    expect(onClose).toHaveBeenCalledOnce();
    expect(writes).toEqual([]);
  });

  it("saves in a folder it made only once that folder has been read", async () => {
    const writes = serve({ entries: [inbox], answers: [refused(409, "name_conflict")] });
    const { picker, onSaved } = choosePlace();
    await press("收件箱", picker);
    await within(picker).findByText("这里没有子文件夹");
    await press("新建文件夹", picker);
    await userEvent.type(within(picker).getByRole("textbox", { name: "新文件夹名称" }), "另存{Enter}");
    expect(await within(picker).findByRole("alert")).toHaveTextContent("这里已有同名项目（不区分大小写）");
    server.use(http.untyped.get("/api/v1/spaces/:spaceId/entries", refused(503, "volume_unavailable"), { once: true }));
    await press("创建", picker);
    expect(await within(picker).findByText(unreadable)).toBeVisible();
    expect(within(picker).getByRole("navigation", { name: "保存位置" })).toHaveTextContent("个人空间收件箱另存");
    expect(within(picker).getByRole("button", { name: "保存到此文件夹" })).toBeDisabled();
    expect(within(picker).getByRole("button", { name: "新建文件夹" })).toBeDisabled();
    await press("重试读取文件夹", picker);
    await saveHere(picker);
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    const made: Write = [`spaces/${ownSpace.id}/directories`, { parentId: inbox.id, name: "另存" }];
    const target = { rootId: ownSpace.id, parentId: "folder:另存" };
    expect(writes).toEqual([
      made,
      made,
      ["shares/s1/save", { requestId: expect.any(String), entryIds: ["e1"], target }],
    ]);
  });

  it("saves in the same folder again under its key after a lost answer, elsewhere under another", async () => {
    const writes = serve({ entries: [inbox], answers: [lost, lost] });
    const { picker, onSaved } = choosePlace();
    const failed = () => within(picker).findByText("网络连接中断，请检查网络后重试");
    await press("收件箱", picker);
    await saveHere(picker);
    await failed();
    await press("共享空间", picker);
    await saveHere(picker);
    await failed();
    await press("个人空间", within(picker).getByRole("navigation", { name: "目标空间" }));
    await press("收件箱", picker);
    await saveHere(picker);
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    const [first, second, again] = writes;
    expect(first[1]?.target).toEqual({ rootId: ownSpace.id, parentId: inbox.id });
    expect(second[1]?.target).toEqual({ rootId: sharedSpace.id, parentId: "" });
    expect(second[1]?.requestId).not.toBe(first[1]?.requestId);
    expect(again).toEqual(first);
  });
});

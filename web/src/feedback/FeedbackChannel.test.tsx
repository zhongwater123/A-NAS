import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { rememberPerson } from "../people/people";
import { deferred } from "../test/deferred";
import { feedbackComment, feedbackItem } from "../test/handlers/feedback";
import { formOf, http } from "../test/server";
import type { FeedbackItem } from "./api";
import { captureDesktop } from "./capture";
import { FeedbackChannel } from "./FeedbackChannel";
import {
  cardOf,
  choose,
  openPanel,
  pasted,
  picture,
  press,
  refuse,
  serve,
  setupFeedback,
  shown,
  showPanel,
  writes,
} from "./testFeedback";
import { describeTime, fullTime } from "./time";

vi.mock("./capture", async (original) => ({
  ...(await original<typeof import("./capture")>()),
  captureDesktop: vi.fn(),
}));

setupFeedback();

const image = (id: string) => ({ id: `feedback-image:${id}`, contentType: "image/png" as const, sizeBytes: 2048 });
const reply = feedbackComment("feedback-comment:reply", {
  text: "我这边也能复现",
  images: [image("reply")],
  createdBy: "lin",
});
const upload = feedbackItem("feedback:upload", {
  text: "上传 2 GB 视频时进度停在 99%",
  images: [image("stuck"), image("log")],
  createdBy: "lin",
  createdAt: "2026-10-12T08:00:00Z",
  comments: [reply],
});
const heic = feedbackItem("feedback:heic", { text: "希望相册支持 HEIC", version: 3 });
const subtitles = feedbackItem("feedback:subtitles", {
  text: "全屏字幕偏小",
  createdBy: "lin",
  createdAt: "2026-10-11T07:00:00Z",
  resolved: true,
  resolvedBy: "lin",
  resolvedById: "user:lin",
  resolvedAt: "2026-10-12T06:00:00Z",
});
const uploadPath = "/api/v1/feedback/feedback%3Aupload";
const replyPath = `${uploadPath}/comments/feedback-comment%3Areply`;
const heicPath = "/api/v1/feedback/feedback%3Aheic";

type Card = Awaited<ReturnType<typeof cardOf>>;

// Whether a line runs through the whole text: feedback.css draws it as the
// text's background, which grows across it when the item is handled.
const struck = (text: HTMLElement) => getComputedStyle(text).backgroundSize.startsWith("100%");

// edit opens the editor of the item, or of its only comment.
async function edit(card: Card, what: string) {
  if (what === "评论") await press(card, "1 条评论");
  await press(card, `编辑${what}`);
  return within(card.getByRole("form", { name: `编辑${what}` }));
}

async function write(field: HTMLElement, text: string) {
  await userEvent.clear(field);
  await userEvent.type(field, text);
}

describe("the list", () => {
  it("counts what is open on its button and sorts each filter, the latest first", async () => {
    // Written before 全屏字幕偏小, and handled after it and after the last open one was written.
    const glare = {
      ...subtitles,
      id: "feedback:glare",
      text: "夜间模式太亮",
      createdAt: "2026-10-09T07:00:00Z",
      resolvedAt: "2026-10-12T09:00:00Z",
    };
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const panel = await showPanel([subtitles, heic, glare, upload]);
    // A window wider than the screen makes the desktop scrollable; focusing
    // the composer must not scroll it.
    await waitFor(() => expect(panel.getByLabelText("新反馈内容")).toHaveFocus());
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    const listed = () => panel.getAllByText(/视频|相册|字幕|夜间/).map((text) => text.textContent);

    expect(await panel.findByRole("tab", { name: "待处理 2" })).toHaveAttribute("aria-selected", "true");
    expect(listed()).toEqual([upload.text, heic.text]);
    expect(panel.queryByText("没有待处理的反馈")).toBeNull();
    await choose(panel, "已处理 2");
    expect(listed()).toEqual([glare.text, subtitles.text]);
    await choose(panel, "全部 4");
    expect(listed()).toEqual([upload.text, heic.text, glare.text, subtitles.text]);

    await press(panel, "关闭问题反馈");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "问题反馈，2 条待处理" })).toHaveFocus();
  });

  it("says that a filter has nothing to show", async () => {
    const panel = await showPanel([]);
    expect(await panel.findByRole("heading", { name: "没有待处理的反馈" })).toBeVisible();
    await choose(panel, "已处理 0");
    expect(panel.getByRole("heading", { name: "还没有已处理的反馈" })).toBeVisible();
    await choose(panel, "全部 0");
    expect(panel.getByRole("heading", { name: "还没有反馈" })).toBeVisible();
  });

  it("names people by nickname and avatar, and a deleted account by the name it had", async () => {
    rememberPerson({ id: "user:mei", username: "mei", nickname: "小梅", avatarVersion: "0123abcd" });
    // The lin who wrote and handled 全屏字幕偏小 is gone; a newer account took the name.
    rememberPerson({ id: "user:lin-2", username: "lin", nickname: "新林" });
    const updatedAt = "2026-10-12T09:00:00Z";
    const byMei = { ...feedbackItem(heic.id, { ...heic, createdBy: "mei" }), updatedBy: "mei", updatedAt };
    const panel = await showPanel([{ ...byMei, createdById: "user:mei", updatedById: "user:mei" }, subtitles]);
    await choose(panel, "全部 2");
    const [mei, lin] = [await cardOf(heic.text), await cardOf(subtitles.text)];
    expect(mei.getByText("小梅").previousElementSibling?.querySelector("img")).toHaveAttribute(
      "src",
      "/api/v1/users/user%3Amei/avatar?v=0123abcd",
    );
    expect(mei.getByText("已编辑")).toHaveAttribute("title", `小梅 于 ${fullTime(updatedAt)} 编辑`);
    expect(lin.getByText("lin").previousElementSibling).toHaveTextContent("L");
    lin.getByText("lin 已处理");
  });

  it.each(["一行\n".repeat(7), "长".repeat(221)])("folds a long text until it is asked for", async (text) => {
    const panel = await showPanel([{ ...heic, text }]);
    await userEvent.click(await panel.findByRole("button", { name: "展开全文" }));
    await press(panel, "收起");
    expect(panel.getByRole("button", { name: "展开全文" })).toBeVisible();
  });

  it("strikes a handled item through and keeps it in place until the view changes", async () => {
    let answers = 0;
    const panel = await showPanel(
      [upload, heic],
      http.patch("/api/v1/feedback/{feedbackId}", async ({ request, response }) => {
        if (answers++ === 0) return response.untyped(refuse(503, "feedback_unavailable"));
        const { resolved } = await request.json();
        const by = { resolvedBy: "owner", resolvedAt: "2026-10-12T09:00:00Z" };
        return response(200).json({ ...heic, resolved, ...(resolved && by) });
      }),
    );
    const card = await cardOf(heic.text);
    const text = card.getByText(heic.text);
    const tick = (name: string) => userEvent.click(card.getByRole("checkbox", { name }));

    await tick("标记为已处理");
    expect(await card.findByRole("alert")).toHaveTextContent("服务暂时不可用，请稍后重试");
    expect(struck(text)).toBe(false);

    await tick("标记为已处理");
    expect(card.getByRole("checkbox", { name: "标记为待处理" })).toBeChecked();
    expect(struck(text)).toBe(true);
    await card.findByText("owner 已处理");
    await tick("标记为待处理");
    await panel.findByRole("tab", { name: "待处理 2" });
    await tick("标记为已处理");
    await choose(panel, "已处理 1");
    await choose(panel, "待处理 1");
    expect(panel.queryByText(heic.text)).toBeNull();
    const patched = (resolved: boolean) => [`PATCH ${heicPath}`, { resolved }];
    expect(writes).toEqual([patched(true), patched(true), patched(false), patched(true)]);
  });

  it("deletes an item only after confirming", async () => {
    const panel = await showPanel(
      [upload, heic],
      http.delete("/api/v1/feedback/{feedbackId}", ({ response }) => response(204).empty()),
    );
    const card = await cardOf(heic.text);
    await press(card, "删除反馈");
    card.getByText("删除后所有人都看不到这条反馈。");
    await press(card, "取消");
    expect(writes).toEqual([]);
    await press(card, "删除反馈");
    await press(card, "删除");
    await waitFor(() => expect(panel.queryByText(heic.text)).toBeNull());
    expect(writes).toEqual([[`DELETE ${heicPath}`]]);
    panel.getByRole("tab", { name: "待处理 1" });
  });

  it("opens attached images in a viewer that Escape closes without closing the panel", async () => {
    await showPanel([upload]);
    const card = await cardOf(upload.text);
    const thumbnail = card.getByRole("button", { name: "查看附图 1" });
    expect(thumbnail.querySelector("img")).toHaveAttribute("src", `${uploadPath}/images/feedback-image%3Astuck`);
    await userEvent.click(thumbnail);
    const viewer = within(screen.getByRole("dialog", { name: "查看图片" }));
    expect(viewer.getByRole("img", { name: "图片 1/2" })).toHaveAttribute("src", expect.stringContaining("stuck"));
    await press(viewer, "下一张");
    expect(viewer.getByRole("img", { name: "图片 2/2" })).toHaveAttribute("src", expect.stringContaining("log"));
    await press(viewer, "上一张");
    viewer.getByRole("img", { name: "图片 1/2" });
    await userEvent.keyboard("{ArrowLeft}{ArrowRight}{Escape}");
    expect(screen.queryByRole("dialog", { name: "查看图片" })).toBeNull();
    screen.getByRole("dialog", { name: "问题反馈" });
    expect(thumbnail).toHaveFocus();
  });
});

describe("writing an item", () => {
  it("sends the text with its images, and keeps the draft until it is taken", async () => {
    const created = feedbackItem("feedback:new", { text: "设置页面错位" });
    const refused = deferred();
    vi.mocked(captureDesktop).mockResolvedValue(picture("webp"));
    let panel = await showPanel(
      [heic],
      http.post("/api/v1/feedback", async ({ response }) => {
        if (writes.length > 1) return response(201).json(created);
        await refused.promise;
        return response.untyped(refuse(503, "feedback_unavailable"));
      }),
    );
    const field = () => panel.getByLabelText("新反馈内容");
    await userEvent.type(field(), created.text);
    fireEvent.paste(field(), pasted(picture("png")));
    const dropped = [picture("jpeg"), picture("png", "多余.png")];
    fireEvent.drop(field(), { dataTransfer: { files: dropped, types: ["Files"] } });
    await userEvent.upload(panel.getByLabelText("选择图片"), picture("gif"));
    await press(panel, "移除多余.png");
    await press(panel, "截取界面");
    await panel.findByRole("button", { name: "查看界面截图" });

    await press(panel, "提交");
    expect(panel.getByRole("button", { name: "提交" })).toBeDisabled();
    await act(async () => refused.resolve());
    expect(await panel.findByRole("alert")).toHaveTextContent("服务暂时不可用，请稍后重试");
    await press(panel, "关闭问题反馈");
    panel = await openPanel();
    expect(field()).toHaveValue(created.text);
    panel.getByText("4/6");

    // What was just sent shows, whichever filter was chosen.
    await choose(panel, "已处理 0");
    await userEvent.type(field(), "{Control>}{Enter}{/Control}");
    await cardOf(created.text);
    expect(field()).toHaveValue("");
    expect(panel.queryByRole("list", { name: "附图" })).toBeNull();
    const images = ["image/png", "image/jpeg", "image/gif", "image/webp"];
    const sent = ["POST /api/v1/feedback", { text: created.text, version: null, keep: [], images }];
    expect(writes).toEqual([sent, sent]);
  });

  it.each([
    { files: [picture("svg+xml")], says: "只支持 PNG、JPEG、GIF 或 WebP 图片", kept: 0 },
    {
      files: [new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.png", { type: "image/png" }), picture("png")],
      says: "单张图片不能超过 10 MiB",
      kept: 1,
    },
    { files: Array.from({ length: 7 }, () => picture("png")), says: "最多添加 6 张图片", kept: 6 },
    { files: [picture("png")], text: "长".repeat(5001), says: "文字最多 5000 字，当前 5001 字", kept: 1 },
  ])("does not take what the server would refuse: $says", async ({ files, text = "", says, kept }) => {
    const panel = await showPanel([]);
    const field = panel.getByLabelText("新反馈内容");
    fireEvent.change(field, { target: { value: text } });
    fireEvent.paste(field, pasted(...files));
    expect(panel.getByRole("alert")).toHaveTextContent(says);
    expect(panel.queryAllByRole("button", { name: "移除粘贴的图片" })).toHaveLength(kept);
    const submit = panel.getByRole<HTMLButtonElement>("button", { name: "提交" });
    expect(submit.disabled).toBe(kept === 0 || text.length > 5000);
  });

  it.each([
    { doing: "an edit", code: "text_too_long", says: "文字最多 5000 字", send: ["编辑反馈", "保存"] },
    { doing: "a deletion", code: "forbidden", says: "没有权限执行这项操作", send: ["删除反馈", "删除"] },
    { doing: "a comment", code: "too_many_images", says: "每条评论最多 3 张图片", send: ["1 条评论", "评论"] },
    {
      doing: "a comment's edit",
      code: "text_too_long",
      says: "文字最多 2000 字",
      send: ["1 条评论", "编辑评论", "保存"],
    },
    {
      doing: "a comment's deletion",
      code: "forbidden",
      says: "没有权限执行这项操作",
      send: ["1 条评论", "删除评论", "删除"],
    },
  ])("says why $doing was refused", async ({ code, says, send }) => {
    const refused = http.untyped.all("*/feedback/feedback*", ({ request }) =>
      request.method === "GET" ? undefined : refuse(422, code),
    );
    await showPanel([upload], refused);
    const card = await cardOf(upload.text);
    for (const name of send) {
      const box = name === "评论" ? card.getByLabelText("写评论内容") : undefined;
      if (box) await userEvent.type(box, "一样");
      await press(card, name);
    }
    expect(await card.findByRole("alert")).toHaveTextContent(says);
  });
});

describe("editing", () => {
  it("holds an edit steady until the save is back, and a cancelled one changes nothing", async () => {
    const saved = deferred();
    const text = "已在 1.0.2 修复";
    await showPanel(
      [upload],
      http.put("/api/v1/feedback/{feedbackId}", async ({ response }) => {
        await saved.promise;
        return response(200).json({ ...upload, text, version: 2, updatedBy: "owner", updatedAt: upload.createdAt });
      }),
    );
    const card = await cardOf(upload.text);
    let editor = await edit(card, "反馈");
    await press(editor, "移除附图 1");
    await press(editor, "取消");
    editor = await edit(card, "反馈");
    editor.getByRole("button", { name: "移除附图 2" });
    await press(editor, "移除附图 1");
    const field = editor.getByRole("textbox");
    await write(field, text);
    fireEvent.paste(field, pasted(picture("png")));

    await press(editor, "保存");
    expect(field).toHaveAttribute("readonly");
    fireEvent.paste(field, pasted(picture("png")));
    for (const name of ["移除附图 1", "移除粘贴的图片", "保存"])
      expect(editor.getByRole("button", { name })).toBeDisabled();
    await act(async () => saved.resolve());
    await card.findByText(text, shown);
    card.getByText("已编辑");
    const sent = { text, version: "1", keep: ["feedback-image:log"], images: ["image/png"] };
    expect(writes).toEqual([[`PUT ${uploadPath}`, sent]]);
  });

  // An item and a comment are saved over somebody else's change the same way.
  const kinds = [
    { what: "反馈", path: uploadPath, was: upload, item: (change: object) => ({ ...upload, ...change }) },
    {
      what: "评论",
      path: replyPath,
      was: reply,
      item: (change: object) => ({ ...upload, comments: [{ ...reply, ...change }] }),
    },
  ];

  it.each(kinds)("saves a $what over somebody's change only after showing it", async ({ what, path, was, item }) => {
    const at = "2026-10-12T09:00:00Z";
    const theirs = { text: "只在全屏时出现", images: [image("theirs")], version: 2, updatedBy: "mei", updatedAt: at };
    const mine = { text: "已在 1.0.2 修复", version: 3, updatedBy: "owner", updatedAt: at };
    let list: FeedbackItem[] | undefined = [upload];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    onTestFinished(() => void vi.useRealTimers());
    const panel = await showPanel(
      [upload],
      http.get("/api/v1/feedback", ({ response }) =>
        list ? response(200).json({ items: list }) : response.untyped(refuse(503, "feedback_unavailable")),
      ),
      http.untyped.put(path, ({ request }) => {
        if (formOf(request).get("version") === "2") return HttpResponse.json(item(mine));
        return refuse(409, what === "反馈" ? "feedback_changed" : "comment_changed");
      }),
    );
    const card = await cardOf(upload.text);
    const editor = await edit(card, what);
    const field = editor.getByRole("textbox");
    const save = editor.getByRole("button", { name: "保存" });
    await write(field, "已在 1.0.2");
    fireEvent.paste(field, pasted(picture("png")));
    // A poll brings the change into the list, but the editor does not show it.
    list = [item(theirs), heic];
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await panel.findByRole("tab", { name: "待处理 2" });

    // Neither a failed read nor the refused version again proves anything.
    list = undefined;
    await userEvent.click(save);
    await editor.findByText("没能核对最新版本。你的内容仍在，请先核对再保存。");
    list = [upload];
    await press(editor, "核对最新版本");
    await editor.findByRole("button", { name: "核对最新版本" });
    expect(save).toBeDisabled();
    await userEvent.type(field, " 修复{Control>}{Enter}{/Control}");

    list = [item(theirs)];
    await press(editor, "核对最新版本");
    await editor.findByText(theirs.text);
    editor.getByText(`mei 刚刚修改了这条${what}`);
    expect(field).toHaveValue(mine.text);
    await userEvent.click(save);
    await card.findByText(mine.text, shown);
    card.getByText("已编辑");
    const sent = { text: mine.text, images: ["image/png"] };
    expect(writes).toEqual([
      [`PUT ${path}`, { ...sent, text: "已在 1.0.2", version: "1", keep: was.images.map(({ id }) => id) }],
      [`PUT ${path}`, { ...sent, version: "2", keep: ["feedback-image:theirs"] }],
    ]);
  });

  it.each([
    { what: "反馈", status: 404, code: "not_found", gone: upload.text, left: [heic] },
    { what: "反馈", status: 409, code: "feedback_changed", gone: upload.text, left: [heic] },
    { what: "评论", status: 404, code: "not_found", gone: upload.text, left: [heic] },
    { what: "评论", status: 404, code: "comment_not_found", gone: reply.text, left: [{ ...upload, comments: [] }] },
    { what: "评论", status: 409, code: "comment_changed", gone: reply.text, left: [{ ...upload, comments: [] }] },
  ])("closes the editor when its $what is gone ($code)", async ({ what, status, code, gone, left }) => {
    let items: FeedbackItem[] = [upload, heic];
    await showPanel(
      () => items,
      http.untyped.put("*", () => {
        items = left;
        return refuse(status, code);
      }),
    );
    await press(await edit(await cardOf(upload.text), what), "保存");
    await waitFor(() => expect(screen.queryByText(gone)).toBeNull());
    expect(screen.queryByRole("form", { name: `编辑${what}` })).toBeNull();
    screen.getByText(left[0].text);
  });

  it("leaves the next edit alone when what a cancelled one waited for arrives", async () => {
    const shot = deferred<Blob>();
    const check = deferred();
    vi.mocked(captureDesktop).mockReturnValueOnce(shot.promise);
    let conflict = false;
    await showPanel(
      [heic],
      http.get("/api/v1/feedback", async ({ response }) => {
        if (!conflict) return response(200).json({ items: [heic] });
        await check.promise;
        return response(200).json({ items: [{ ...heic, text: "其他人改过的", version: 4 }, upload] });
      }),
      http.put("/api/v1/feedback/{feedbackId}", ({ response }) => {
        conflict = true;
        return response.untyped(refuse(409, "feedback_changed"));
      }),
    );
    const card = await cardOf(heic.text);
    let editor = await edit(card, "反馈");
    await press(editor, "截取界面");
    await press(editor, "取消");
    editor = await edit(card, "反馈");
    await press(editor, "保存");
    await editor.findByText("正在核对这条反馈的最新版本…");
    await press(editor, "取消");

    editor = await edit(card, "反馈");
    await userEvent.type(editor.getByRole("textbox"), "，还有 HEIF");
    shot.resolve(picture("png"));
    check.resolve();
    await cardOf(upload.text);
    expect(editor.getByRole("textbox")).toHaveValue("希望相册支持 HEIC，还有 HEIF");
    expect(editor.queryByRole("status")).toBeNull();
    expect(editor.queryByRole("list", { name: "附图" })).toBeNull();
    expect(editor.getByRole("button", { name: "保存" })).toBeEnabled();
  });

  it("ends an edit with Esc, which first only dismisses the pinyin candidates", async () => {
    const panel = await showPanel([heic]);
    fireEvent.keyDown(panel.getByLabelText("新反馈内容"), { key: "Escape", isComposing: true });
    const field = (await edit(await cardOf(heic.text), "反馈")).getByRole("textbox");
    await userEvent.type(field, "，还有 HEIF");
    fireEvent.keyDown(field, { key: "Escape", isComposing: true });
    expect(field).toBeInTheDocument();
    expect(field).toHaveValue("希望相册支持 HEIC，还有 HEIF");
    await userEvent.type(field, "{Escape}");
    expect(field).not.toBeInTheDocument();
    screen.getByRole("dialog", { name: "问题反馈" });
  });
});

describe("comments", () => {
  it("open from their count, and take another with at most three images", async () => {
    const answer = feedbackComment("feedback-comment:new", { text: "1.0.2 会支持" });
    await showPanel(
      [upload, heic],
      http.post("/api/v1/feedback/{feedbackId}/comments", ({ response }) =>
        response(201).json({ ...heic, comments: [answer] }),
      ),
    );
    const discussed = await cardOf(upload.text);
    expect(discussed.queryByText(reply.text)).toBeNull();
    await press(discussed, "1 条评论");
    discussed.getByText(reply.text);
    await press(discussed, "查看评论附图 1");
    expect(screen.getByRole("img", { name: "图片 1/1" })).toHaveAttribute(
      "src",
      `${uploadPath}/images/feedback-image%3Areply`,
    );
    await userEvent.keyboard("{Escape}");

    // An empty thread opens straight into the comment box.
    const card = await cardOf(heic.text);
    await press(card, "写评论");
    const box = card.getByLabelText("写评论内容");
    expect(box).toHaveFocus();
    await userEvent.type(box, answer.text);
    fireEvent.paste(box, pasted(picture("png"), picture("jpeg"), picture("gif"), picture("webp")));
    expect(card.getByRole("alert")).toHaveTextContent("最多添加 3 张图片");
    await press(card, "评论");
    await card.findByText(answer.text, shown);
    card.getByRole("button", { name: "1 条评论" });
    expect(box).toHaveValue("");
    const images = ["image/png", "image/jpeg", "image/gif"];
    expect(writes).toEqual([[`POST ${heicPath}/comments`, { text: answer.text, version: null, keep: [], images }]]);
  });

  it("keep what was written after one was sent, though the thread was folded", async () => {
    const sent = deferred();
    await showPanel(
      [heic],
      http.post("/api/v1/feedback/{feedbackId}/comments", async ({ response }) => {
        await sent.promise;
        return response(201).json({ ...heic, comments: [reply] });
      }),
    );
    const card = await cardOf(heic.text);
    await press(card, "写评论");
    await userEvent.type(card.getByLabelText("写评论内容"), reply.text);
    await press(card, "评论");
    await press(card, "写评论");
    await press(card, "写评论");
    const box = card.getByLabelText("写评论内容");
    await write(box, "下一条");
    fireEvent.paste(box, pasted(picture("png")));
    expect(card.getByRole("button", { name: "评论" })).toBeDisabled();
    await act(async () => sent.resolve());
    await card.findByText(reply.text, shown);
    expect(box).toHaveValue("下一条");
    card.getByText("1/3");
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    expect(card.getByRole("button", { name: "评论" })).toBeEnabled();
  });

  it("go only after confirming", async () => {
    await showPanel(
      [upload],
      http.delete("/api/v1/feedback/{feedbackId}/comments/{commentId}", ({ response }) =>
        response(200).json({ ...upload, comments: [] }),
      ),
    );
    const card = await cardOf(upload.text);
    await press(card, "1 条评论");
    await press(card, "删除评论");
    card.getByText("删除这条评论？");
    expect(writes).toEqual([]);
    await press(card, "删除");
    await waitFor(() => expect(card.queryByText(reply.text)).toBeNull());
    expect(writes).toEqual([[`DELETE ${replyPath}`]]);
    card.getByRole("button", { name: "写评论" });
  });
});

describe("the button", () => {
  it.each([
    { phone: "", window: "", hidden: true },
    { phone: undefined, window: "", hidden: false },
    { phone: "", window: undefined, hidden: false },
  ])("hides only behind a window on a phone: $phone $window", async ({ phone, window, hidden }) => {
    serve([]);
    render(
      <main data-phone={phone} data-window-shown={window}>
        <FeedbackChannel />
      </main>,
    );
    // Hidden, it has no accessible name to find it by.
    const button = await screen.findByTitle("问题反馈（可上下拖动）");
    expect(getComputedStyle(button).display === "none").toBe(hidden);
  });

  it("stays where it was dragged, and does not open the panel for that", async () => {
    serve([]);
    const shell = document.createElement("main");
    vi.spyOn(shell, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 1000, 1000));
    // jsdom lays nothing out.
    vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockReturnValue(shell);
    const page = render(<FeedbackChannel />);
    const button = screen.getByRole("button", { name: "问题反馈" });
    fireEvent.pointerDown(button, { clientY: 680 });
    fireEvent.pointerMove(window, { clientY: 400 });
    expect(button.style.top).toContain("30%");
    fireEvent.pointerUp(window);
    fireEvent.click(button);
    expect(screen.queryByRole("dialog")).toBeNull();
    page.unmount();
    render(<FeedbackChannel />);
    expect(screen.getByRole("button", { name: "问题反馈" }).style.top).toContain("30%");
  });
});

describe("describeTime", () => {
  const now = new Date(2026, 9, 12, 15, 30);
  it.each([
    [new Date(2026, 9, 12, 15, 29, 30), "刚刚"],
    [new Date(2026, 9, 12, 15, 5), "25 分钟前"],
    [new Date(2026, 9, 12, 9, 7), "今天 09:07"],
    [new Date(2026, 9, 11, 22, 0), "昨天 22:00"],
    [new Date(2026, 2, 1, 8, 0), "3月1日"],
    [new Date(2025, 11, 31, 8, 0), "2025年12月31日"],
  ])("says %s as %s", (moment, said) => {
    expect(describeTime(moment.toISOString(), now)).toBe(said);
  });
});

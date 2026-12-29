import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { forgetPeople, rememberPerson } from "../people/people";
import { deferred } from "../test/deferred";
import { feedbackComment, feedbackHandlers, feedbackItem, feedbackSummaryHandler } from "../test/handlers/feedback";
import { apiError, formOf, http, server } from "../test/server";
import type { FeedbackItem } from "./api";
import { captureDesktop } from "./capture";
import { FeedbackChannel } from "./FeedbackChannel";
import { describeTime } from "./time";

const capture = vi.hoisted(() => ({ result: undefined as Blob | undefined }));
vi.mock("./capture", async (original) => ({
  ...(await original<typeof import("./capture")>()),
  captureDesktop: vi.fn(async () => {
    if (!capture.result) throw new Error("capture failed");
    return capture.result;
  }),
}));

const upload = feedbackItem("feedback:upload", {
  text: "上传 2 GB 视频时进度停在 99%",
  images: [{ id: "feedback-image:shot", contentType: "image/png", sizeBytes: 2048 }],
  createdBy: "lin",
  createdAt: "2026-10-12T08:00:00Z",
});
const heic = feedbackItem("feedback:heic", {
  text: "希望相册支持 HEIC",
  version: 3,
  createdBy: "owner",
  createdAt: "2026-10-12T07:00:00Z",
});
const reply = feedbackComment("feedback-comment:reply", {
  text: "我这边也能复现",
  images: [{ id: "feedback-image:reply", contentType: "image/png", sizeBytes: 1024 }],
  createdBy: "lin",
  createdAt: "2026-10-12T06:30:00Z",
});
const subtitles = feedbackItem("feedback:subtitles", {
  text: "全屏字幕偏小",
  createdBy: "owner",
  createdAt: "2026-10-11T07:00:00Z",
  resolved: true,
  resolvedBy: "lin",
  resolvedAt: "2026-10-12T06:00:00Z",
  comments: [reply],
});

// The text of an item or a comment as the list shows it, not the draft in an
// editor's text box.
const shown = { ignore: "textarea" };

// Whether a line runs through the whole text: feedback.css draws it as the
// text's background, which grows across it when the item is handled.
const struck = (text: HTMLElement) => getComputedStyle(text).backgroundSize.startsWith("100%");

const png = (name = "shot.png") => new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });

beforeEach(() => {
  localStorage.clear();
  setSession({
    csrfToken: "csrf-test",
    expiresAt: "2026-10-12T20:00:00Z",
    user: {
      id: "user:owner",
      username: "owner",
      role: "admin",
      status: "active",
      createdAt: "2026-10-01T00:00:00Z",
      mustChangePassword: false,
    },
  });
  let next = 0;
  vi.stubGlobal(
    "URL",
    Object.assign(URL, { createObjectURL: vi.fn(() => `blob:preview-${++next}`), revokeObjectURL: vi.fn() }),
  );
  capture.result = undefined;
});
afterEach(() => {
  vi.unstubAllGlobals();
  setSession();
  forgetPeople();
});

// The panel's code loads the first time it opens, so it shows a moment after the click.
async function openPanel(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: /^问题反馈(，\d+ 条待处理)?$/ }));
  return screen.findByRole("dialog", { name: "问题反馈" });
}

describe("问题反馈", () => {
  it.each(["create", "delete"] as const)("keeps a confirmed %s when an older list read arrives", async (action) => {
    const created = feedbackItem("feedback:new", { text: "提交后不能消失" });
    const other = feedbackItem("feedback:other", { text: "后续刷新也能读到其他反馈" });
    let items = [heic];
    let reads = 0;
    let oldSignal: AbortSignal | undefined;
    let release = () => {};
    const old = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      feedbackSummaryHandler(() => items),
      http.get("/api/v1/feedback", async ({ request, response }) => {
        const snapshot = items;
        if (++reads === 2) {
          oldSignal = request.signal;
          await old;
        }
        return response(200).json({ items: snapshot });
      }),
      http.post("/api/v1/feedback", ({ response }) => {
        items = [created, heic];
        return response(201).json(created);
      }),
      http.delete("/api/v1/feedback/{feedbackId}", ({ response }) => {
        items = [];
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    try {
      let panel = await openPanel(user);
      await within(panel).findByText(heic.text, shown);
      await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
      panel = await openPanel(user);
      await waitFor(() => expect(oldSignal).toBeDefined());
      await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
      panel = await openPanel(user);
      expect(reads).toBe(2);
      expect(oldSignal?.aborted).toBe(false);

      if (action === "create") {
        await user.type(within(panel).getByLabelText("新反馈内容"), created.text);
        await user.click(within(panel).getByRole("button", { name: "提交" }));
        expect(await within(panel).findByText(created.text, shown)).toBeTruthy();
      } else {
        const row = within(panel).getByText(heic.text, shown).closest("li") as HTMLElement;
        await user.click(within(row).getByRole("button", { name: "删除反馈" }));
        await user.click(within(row).getByRole("button", { name: "删除" }));
        await waitFor(() => expect(within(panel).queryByText(heic.text, shown)).toBeNull());
      }

      expect(oldSignal?.aborted).toBe(true);
      await act(async () => release());
      if (action === "create") expect(within(panel).getByText(created.text, shown)).toBeTruthy();
      else expect(within(panel).queryByText(heic.text, shown)).toBeNull();

      items = [...items, other];
      await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
      const reopened = await openPanel(user);
      expect(await within(reopened).findByText(other.text, shown)).toBeTruthy();
    } finally {
      release();
    }
  });

  it("hides its button behind a window on a phone, not on a computer", async () => {
    server.use(...feedbackHandlers(() => []));
    const { rerender } = render(
      <main data-phone="" data-window-shown="">
        <FeedbackChannel />
      </main>,
    );
    // Hidden, it has no accessible name to find it by.
    const button = await screen.findByTitle("问题反馈（可上下拖动）");
    expect(getComputedStyle(button).display).toBe("none");
    rerender(
      <main data-window-shown="">
        <FeedbackChannel />
      </main>,
    );
    expect(getComputedStyle(button).display).not.toBe("none");
    rerender(
      <main data-phone="">
        <FeedbackChannel />
      </main>,
    );
    expect(getComputedStyle(button).display).not.toBe("none");
  });

  it("names authors by nickname next to their avatar", async () => {
    rememberPerson({ id: "user:lin", username: "lin", nickname: "林老师", avatarVersion: "0123abcd" });
    server.use(...feedbackHandlers(() => [upload, heic]));
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    const card = (await within(panel).findByText(upload.text)).closest("li") as HTMLElement;
    expect(within(card).getByText("林老师")).toBeTruthy();
    expect(within(card).queryByText("lin")).toBeNull();
    // The avatar comes right before the name; it is decorative, the name is read.
    const avatar = (name: HTMLElement) => name.previousElementSibling;
    expect(avatar(within(card).getByText("林老师"))?.querySelector("img")?.getAttribute("src")).toBe(
      "/api/v1/users/user%3Alin/avatar?v=0123abcd",
    );
    // An author without a profile keeps the account name and its initial.
    const other = within(panel).getByText(heic.text).closest("li") as HTMLElement;
    expect(within(other).getByText("owner")).toBeTruthy();
    expect(avatar(within(other).getByText("owner"))?.textContent).toBe("O");
  });

  it("keeps a deleted account's name on what it wrote and handled when a newer account takes it", async () => {
    // The lin who wrote and handled these was deleted; a newer account took
    // the name and chose a nickname.
    rememberPerson({ id: "user:lin-2", username: "lin", nickname: "新林" });
    const old = feedbackItem("feedback:old", {
      text: "旧账号写的反馈",
      createdBy: "lin",
      createdById: "user:lin",
      createdAt: "2026-10-12T08:00:00Z",
      resolved: true,
      resolvedBy: "lin",
      resolvedById: "user:lin",
      resolvedAt: "2026-10-12T09:00:00Z",
    });
    server.use(...feedbackHandlers(() => [old]));
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    await user.click(within(panel).getByRole("tab", { name: "已处理 1" }));
    const card = (await within(panel).findByText(old.text)).closest("li") as HTMLElement;
    expect(within(card).getByText("lin")).toBeTruthy();
    expect(within(card).getByText(/lin 已处理/)).toBeTruthy();
    expect(within(card).queryByText(/新林/)).toBeNull();
  });

  it("shows the open count on the edge button and lists open items first", async () => {
    server.use(...feedbackHandlers(() => [upload, heic, subtitles]));
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    // A window wider than the screen makes the desktop scrollable; focusing
    // the composer must not scroll it. Run alone, this test loads the panel's
    // code, and the focus follows the panel a task later.
    await waitFor(() => expect(document.activeElement).toBe(within(panel).getByLabelText("新反馈内容")));
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    focus.mockRestore();
    expect(within(panel).getByRole("tab", { name: "待处理 2" }).getAttribute("aria-selected")).toBe("true");
    const list = await within(panel).findByRole("list", { name: "反馈清单" });
    expect(
      within(list)
        .getAllByRole("checkbox")
        .map((box) => box.getAttribute("aria-checked")),
    ).toEqual(["false", "false"]);
    expect(within(list).getByRole("button", { name: "查看附图 1" }).querySelector("img")?.getAttribute("src")).toBe(
      "/api/v1/feedback/feedback%3Aupload/images/feedback-image%3Ashot",
    );

    await user.click(within(panel).getByRole("tab", { name: "已处理 1" }));
    const handled = within(panel).getByText("全屏字幕偏小");
    expect(struck(handled)).toBe(true);
    expect(within(handled.closest("li")!).getByText("（已处理）")).toBeTruthy();
    expect(within(panel).getByText("lin 已处理")).toBeTruthy();
    await user.click(within(panel).getByRole("tab", { name: "全部 3" }));
    expect(
      within(panel)
        .getAllByRole("checkbox")
        .map((box) => box.getAttribute("aria-checked")),
    ).toEqual(["false", "false", "true"]);

    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    expect(screen.queryByRole("dialog", { name: "问题反馈" })).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("问题反馈，2 条待处理");
  });

  it("sends text with pasted and captured images and keeps the panel's draft until it is sent", async () => {
    const created: FeedbackItem = {
      ...heic,
      id: "feedback:new",
      text: "设置页面错位",
      images: [],
      createdAt: "2026-10-12T09:00:00Z",
    };
    const posts: Request[] = [];
    server.use(
      ...feedbackHandlers(() => [heic]),
      http.post("/api/v1/feedback", ({ request, response }) => {
        posts.push(request);
        return response(201).json(created);
      }),
    );
    capture.result = new Blob(["webp"], { type: "image/webp" });
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    let panel = await openPanel(user);
    const composer = within(panel).getByRole("form", { name: "新反馈" });
    await user.type(within(composer).getByLabelText("新反馈内容"), "设置页面错位");
    fireEvent.paste(within(composer).getByLabelText("新反馈内容"), {
      clipboardData: { files: [png()], types: ["Files"] },
    });
    // Only images are accepted.
    fireEvent.paste(within(composer).getByLabelText("新反馈内容"), {
      clipboardData: { files: [new File(["<svg/>"], "x.svg", { type: "image/svg+xml" })], types: ["Files"] },
    });
    expect(within(composer).getByRole("alert").textContent).toBe("只支持 PNG、JPEG、GIF 或 WebP 图片");
    await user.click(within(composer).getByRole("button", { name: "截取界面" }));
    expect(await within(composer).findByRole("button", { name: "查看界面截图" })).toBeTruthy();
    expect(within(composer).getByText("2/6")).toBeTruthy();

    // Closing the panel keeps the draft.
    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    panel = await openPanel(user);
    expect((within(panel).getByLabelText("新反馈内容") as HTMLTextAreaElement).value).toBe("设置页面错位");

    await user.keyboard("{Control>}{Enter}{/Control}");
    await within(panel).findByText("设置页面错位", shown);
    expect(posts).toHaveLength(1);
    const body = formOf(posts[0]);
    expect(body.get("text")).toBe("设置页面错位");
    expect(body.getAll("image").map((image) => (image as File).type)).toEqual(["image/png", "image/webp"]);
    expect(posts[0].headers.get("X-CSRF-Token")).toBe("csrf-test");
    expect((within(panel).getByLabelText("新反馈内容") as HTMLTextAreaElement).value).toBe("");
    expect(within(panel).queryByRole("list", { name: "附图" })).toBeNull();
  });

  it("strikes through a handled item and keeps it in place until the view changes", async () => {
    const patches: Array<{ id: string; body: unknown }> = [];
    server.use(
      ...feedbackHandlers(() => [upload, heic]),
      http.patch("/api/v1/feedback/{feedbackId}", async ({ params, request, response }) => {
        patches.push({ id: params.feedbackId, body: await request.json() });
        return response(200).json({ ...heic, resolved: true, resolvedBy: "owner", resolvedAt: "2026-10-12T09:00:00Z" });
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    const text = await within(panel).findByText("希望相册支持 HEIC");
    const item = text.closest("li")!;
    expect(struck(text)).toBe(false);
    await user.click(within(item).getByRole("checkbox", { name: "标记为已处理" }));
    expect(struck(text)).toBe(true);
    expect(within(item).getByRole("checkbox", { name: "标记为待处理" }).getAttribute("aria-checked")).toBe("true");
    expect(await within(item).findByText("owner 已处理")).toBeTruthy();
    expect(patches).toEqual([{ id: heic.id, body: { resolved: true } }]);
    expect(within(panel).getByRole("tab", { name: "待处理 1" })).toBeTruthy();

    await user.click(within(panel).getByRole("tab", { name: "已处理 1" }));
    await user.click(within(panel).getByRole("tab", { name: "待处理 1" }));
    expect(within(panel).queryByText("希望相册支持 HEIC")).toBeNull();
  });

  it("discards a late capture from a cancelled edit before making a preview", async () => {
    const shot = deferred<Blob>();
    vi.mocked(captureDesktop).mockReturnValueOnce(shot.promise);
    server.use(...feedbackHandlers(() => [heic]));
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    const edit = async () => {
      await user.click(await within(panel).findByRole("button", { name: "编辑反馈" }));
      return within(within(panel).getByRole("form", { name: "编辑反馈" }));
    };
    const old = await edit();
    await user.click(old.getByRole("button", { name: "截取界面" }));
    await user.click(old.getByRole("button", { name: "取消" }));
    const next = await edit();
    const field = next.getByRole("textbox");
    await user.type(field, "第二份");
    await act(async () => shot.resolve(png()));
    expect(field).toHaveValue(heic.text + "第二份");
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("holds a submitted edit steady until the save returns", async () => {
    const saved = deferred();
    server.use(
      ...feedbackHandlers(() => [upload]),
      http.put("/api/v1/feedback/{feedbackId}", async ({ response }) => {
        await saved.promise;
        return response(200).json({ ...upload, version: upload.version + 1 });
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    await user.click(await within(panel).findByRole("button", { name: "编辑反馈" }));
    const editor = within(within(panel).getByRole("form", { name: "编辑反馈" }));
    await user.click(editor.getByRole("button", { name: "保存" }));
    try {
      expect(editor.getByRole("textbox")).toHaveAttribute("readonly");
      expect(editor.getByRole("button", { name: "移除附图 1" })).toBeDisabled();
      fireEvent.paste(editor.getByRole("textbox"), { clipboardData: { files: [png()], types: ["Files"] } });
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    } finally {
      await act(async () => saved.resolve());
    }
    await within(panel).findByText(upload.text, shown);
  });

  it("edits from the version it read and saves over a concurrent edit after showing it", async () => {
    let latest = { ...upload };
    const edits: Array<{ id: string; form: FormData }> = [];
    server.use(
      ...feedbackHandlers(() => [latest]),
      http.put("/api/v1/feedback/{feedbackId}", ({ params, request, response }) => {
        edits.push({ id: params.feedbackId, form: formOf(request) });
        if (edits.length === 1) {
          latest = {
            ...upload,
            text: "进度停在 99%，刷新后才完成",
            version: 2,
            updatedBy: "lin",
            updatedAt: "2026-10-12T09:00:00Z",
          };
          return response(409).json(apiError("feedback_changed", "feedback changed since it was read"));
        }
        return response(200).json({ ...latest, text: "我的版本", images: [], version: 3, updatedBy: "owner" });
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    const item = (await within(panel).findByText(upload.text)).closest("li")!;
    await user.click(within(item).getByRole("button", { name: "编辑反馈" }));
    const editor = within(panel).getByRole("form", { name: "编辑反馈" });
    await user.click(within(editor).getByRole("button", { name: "移除附图 1" }));
    const field = within(editor).getByLabelText("编辑反馈内容");
    await user.clear(field);
    await user.type(field, "我的版本");
    await user.click(within(editor).getByRole("button", { name: "保存" }));

    expect(await within(editor).findByText("lin 刚刚修改了这条反馈")).toBeTruthy();
    expect(within(editor).getByText("进度停在 99%，刷新后才完成")).toBeTruthy();
    expect((field as HTMLTextAreaElement).value).toBe("我的版本");
    await user.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(within(panel).getByText("我的版本", shown)).toBeTruthy());

    expect(edits.map(({ id, form }) => [id, form.get("version"), form.get("text"), form.getAll("keep")])).toEqual([
      [upload.id, "1", "我的版本", []],
      [upload.id, "2", "我的版本", []],
    ]);
    expect(within(panel).getByText("已编辑")).toBeTruthy();
  });

  it("keeps the latest draft when a conflict cannot be read and only saves after a manual check", async () => {
    const external = {
      ...heic,
      text: "其他人已改成第二版",
      version: heic.version + 1,
      updatedBy: "lin",
      updatedAt: "2026-10-12T09:00:00Z",
      resolved: true,
      resolvedAt: "2026-10-12T09:00:00Z",
      resolvedBy: "lin",
    };
    const advanced = { ...external, text: "其他人又改了一次", version: external.version + 1 };
    let published = heic;
    let nextRead: "normal" | "fail" | "stale" = "normal";
    let reads = 0;
    let release = () => {};
    const failedRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    const edits: Array<[string, string, number]> = [];
    server.use(
      feedbackSummaryHandler(() => [published, upload]),
      http.get("/api/v1/feedback", async ({ response }) => {
        reads += 1;
        if (nextRead === "fail") {
          await failedRead;
          return response(503).json(apiError("feedback_unavailable"));
        }
        return response(200).json({ items: [nextRead === "stale" ? heic : published, upload] });
      }),
      http.put("/api/v1/feedback/{feedbackId}", ({ params, request, response }) => {
        expect(params.feedbackId).toBe(heic.id);
        const body = formOf(request);
        const version = Number(body.get("version"));
        const text = String(body.get("text"));
        edits.push([params.feedbackId, text, version]);
        if (version !== published.version) {
          return response(409).json(apiError("feedback_changed"));
        }
        published = { ...published, text, version: version + 1 };
        return response(200).json(published);
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    try {
      const panel = await openPanel(user);
      const item = (await within(panel).findByText(heic.text)).closest("li")!;
      await user.click(within(item).getByRole("button", { name: "编辑反馈" }));
      const editor = within(panel).getByRole("form", { name: "编辑反馈" });
      const field = within(editor).getByRole<HTMLTextAreaElement>("textbox");
      const save = within(editor).getByRole<HTMLButtonElement>("button", { name: "保存" });
      const first = "还没保存的文字";
      const draft = `${first}，核对时继续编辑`;

      await user.clear(field);
      await user.type(field, first);
      nextRead = "fail";
      published = external;
      const initialReads = reads;
      await user.click(save);
      await waitFor(() => expect(reads).toBe(initialReads + 1));
      await user.type(field, "，核对时继续编辑");
      await act(async () => release());

      const retry = await within(panel).findByRole("button", { name: "核对最新版本" });
      expect(within(panel).getByRole("form", { name: "编辑反馈" })).toBe(editor);
      expect(field.value).toBe(draft);
      expect(within(panel).getByText(upload.text)).toBeTruthy();
      expect(save.disabled).toBe(true);
      await user.keyboard("{Control>}{Enter}{/Control}");
      expect(edits).toEqual([[heic.id, first, heic.version]]);

      nextRead = "stale";
      await user.click(retry);
      await waitFor(() =>
        expect(within(editor).getByRole<HTMLButtonElement>("button", { name: "核对最新版本" }).disabled).toBe(false),
      );
      expect(field.value).toBe(draft);
      expect(save.disabled).toBe(true);
      expect(edits).toHaveLength(1);

      nextRead = "normal";
      await user.click(within(editor).getByRole("button", { name: "核对最新版本" }));
      expect(await within(editor).findByText(external.text)).toBeTruthy();
      expect(field.value).toBe(draft);
      expect(edits).toHaveLength(1);

      published = advanced;
      await user.click(save);
      expect(await within(editor).findByText(advanced.text)).toBeTruthy();
      expect(edits).toEqual([
        [heic.id, first, heic.version],
        [heic.id, draft, external.version],
      ]);
      await user.click(save);
      expect(await within(panel).findByText(draft, shown)).toBeTruthy();
      expect(edits).toEqual([
        [heic.id, first, heic.version],
        [heic.id, draft, external.version],
        [heic.id, draft, advanced.version],
      ]);
      expect(reads).toBe(initialReads + 4);
    } finally {
      release();
    }
  });

  it.each(["not found", "missing from the list"] as const)(
    "removes an editor only when the item is %s",
    async (why) => {
      let items = [heic, upload];
      let reads = 0;
      server.use(
        ...feedbackHandlers(() => {
          reads += 1;
          return items;
        }),
        http.put("/api/v1/feedback/{feedbackId}", ({ response }) => {
          items = [upload];
          return why === "not found"
            ? response(404).json(apiError("not_found"))
            : response(409).json(apiError("feedback_changed"));
        }),
      );
      const user = userEvent.setup();
      render(<FeedbackChannel />);
      const panel = await openPanel(user);
      const row = (await within(panel).findByText(heic.text)).closest("li")!;
      await user.click(within(row).getByRole("button", { name: "编辑反馈" }));
      const editor = within(row).getByRole("form", { name: "编辑反馈" });
      const readsBefore = reads;
      await user.click(within(editor).getByRole("button", { name: "保存" }));
      await waitFor(() => expect(within(panel).queryByRole("form", { name: "编辑反馈" })).toBeNull());
      expect(within(panel).getByText(upload.text)).toBeTruthy();
      expect(within(panel).queryByText(heic.text)).toBeNull();
      expect(reads - readsBefore).toBe(why === "not found" ? 0 : 1);
    },
  );

  it.each(["cancel", "close", "another item", "new account"] as const)(
    "does not apply a late conflict check to an editor after %s",
    async (leave) => {
      const updated = { ...heic, text: "之前核对返回的版本", version: heic.version + 1 };
      const marker = feedbackItem("feedback:list-change", { text: "确认之前的清单回包已应用" });
      let holdNextRead = false;
      let heldSignal: AbortSignal | undefined;
      let release = () => {};
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const writes: string[] = [];
      server.use(
        feedbackSummaryHandler(() => [heic, upload]),
        http.get("/api/v1/feedback", async ({ request, response }) => {
          if (holdNextRead) {
            holdNextRead = false;
            heldSignal = request.signal;
            await pending;
            return response(200).json({ items: [updated, upload, marker] });
          }
          return response(200).json({ items: [heic, upload] });
        }),
        http.put("/api/v1/feedback/{feedbackId}", ({ request, params, response }) => {
          expect(params.feedbackId).toBe(heic.id);
          writes.push(String(formOf(request).get("version")));
          return response(409).json(apiError("feedback_changed"));
        }),
      );
      const user = userEvent.setup();
      const page = render(<FeedbackChannel key="first-desktop" />);
      try {
        let panel = await openPanel(user);
        const firstRow = (await within(panel).findByText(heic.text)).closest("li")!;
        await user.click(within(firstRow).getByRole("button", { name: "编辑反馈" }));
        const original = within(panel).getByRole("form", { name: "编辑反馈" });
        holdNextRead = true;
        await user.click(within(original).getByRole("button", { name: "保存" }));
        await waitFor(() => expect(heldSignal).toBeDefined());
        if (leave === "cancel" || leave === "another item") {
          await user.click(within(original).getByRole("button", { name: "取消" }));
        } else if (leave === "close") {
          await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
          panel = await openPanel(user);
        } else {
          // Logging out unmounts the old desktop; the next account mounts its own list.
          setSession({
            csrfToken: "csrf-another-test-account",
            expiresAt: "2026-10-12T20:00:00Z",
            user: {
              id: "user:another",
              username: "another",
              role: "member",
              status: "active",
              createdAt: "2026-10-01T00:00:00Z",
              mustChangePassword: false,
            },
          });
          page.rerender(<FeedbackChannel key="second-desktop" />);
          panel = await openPanel(user);
        }

        const next = leave === "another item" ? upload : heic;
        const row = (await within(panel).findByText(next.text)).closest("li")!;
        await user.click(within(row).getByRole("button", { name: "编辑反馈" }));
        const editor = within(panel).getByRole("form", { name: "编辑反馈" });
        const field = within(editor).getByRole<HTMLTextAreaElement>("textbox");
        await user.clear(field);
        await user.type(field, "这是另一份草稿");
        await act(async () => release());
        if (leave === "new account") {
          expect(heldSignal?.aborted).toBe(true);
          expect(within(panel).queryByText(marker.text)).toBeNull();
        } else {
          expect(await within(panel).findByText(marker.text)).toBeTruthy();
        }
        expect(field.value).toBe("这是另一份草稿");
        expect(within(editor).queryByRole("status")).toBeNull();
        expect(within(editor).getByRole<HTMLButtonElement>("button", { name: "保存" }).disabled).toBe(false);
        expect(writes).toEqual([String(heic.version)]);
      } finally {
        release();
      }
    },
  );

  it("does not treat a canceled lookup's newer cached version as a fresh conflict check", async () => {
    const previous = { ...heic, text: "上次清单里的版本", version: heic.version + 1 };
    const newest = { ...previous, text: "本次核对的版本", version: previous.version + 1 };
    const other = { ...upload, text: "另一条反馈的新版本", version: upload.version + 1 };
    const created = feedbackItem("feedback:added", { text: "检查期间新增的反馈" });
    let items = [heic, upload];
    let holdNext = false;
    let heldSignal: AbortSignal | undefined;
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const edits: Array<[string, number]> = [];
    server.use(
      feedbackSummaryHandler(() => items),
      http.get("/api/v1/feedback", async ({ request, response }) => {
        const snapshot = items;
        if (holdNext) {
          holdNext = false;
          heldSignal = request.signal;
          await pending;
        }
        return response(200).json({ items: snapshot });
      }),
      http.put("/api/v1/feedback/{feedbackId}", ({ params, request, response }) => {
        edits.push([params.feedbackId, Number(formOf(request).get("version"))]);
        if (params.feedbackId === upload.id) items = [previous, other];
        else {
          items = [newest, other];
          holdNext = true;
        }
        return response(409).json(apiError("feedback_changed"));
      }),
      http.post("/api/v1/feedback", ({ response }) => {
        items = [created, ...items];
        return response(201).json(created);
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    try {
      const panel = await openPanel(user);
      const row = (await within(panel).findByText(heic.text)).closest("li")!;
      const otherRow = within(panel).getByText(upload.text).closest("li")!;
      await user.click(within(row).getByRole("button", { name: "编辑反馈" }));
      await user.click(within(otherRow).getByRole("button", { name: "编辑反馈" }));
      const editor = within(row).getByRole("form", { name: "编辑反馈" });
      const otherEditor = within(otherRow).getByRole("form", { name: "编辑反馈" });
      // The other item's read puts a newer (but not current) version of our
      // item in the cache while its editor still holds the original base.
      await user.click(within(otherEditor).getByRole("button", { name: "保存" }));
      expect(await within(otherEditor).findByText(other.text)).toBeTruthy();
      await user.click(within(editor).getByRole("button", { name: "保存" }));
      await waitFor(() => expect(heldSignal).toBeDefined());

      await user.type(within(panel).getByRole("textbox", { name: "新反馈内容" }), created.text);
      await user.click(within(panel).getByRole("button", { name: "提交" }));
      expect(await within(panel).findByText(created.text, shown)).toBeTruthy();
      expect(heldSignal?.aborted).toBe(true);
      await act(async () => release());
      const retry = await within(editor).findByRole("button", { name: "核对最新版本" });
      expect(within(editor).queryByText(previous.text)).toBeNull();

      await user.click(retry);
      expect(await within(editor).findByText(newest.text)).toBeTruthy();
      expect(edits).toEqual([
        [upload.id, upload.version],
        [heic.id, heic.version],
      ]);
      expect(within(panel).getByText(created.text, shown)).toBeTruthy();
    } finally {
      release();
    }
  });

  it("offers the saved images again after an edit that removed one is cancelled", async () => {
    server.use(...feedbackHandlers(() => [upload]));
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    await user.click(await within(panel).findByRole("button", { name: "编辑反馈" }));
    await user.click(within(panel).getByRole("button", { name: "移除附图 1" }));
    expect(within(panel).queryByRole("button", { name: "移除附图 1" })).toBeNull();
    await user.click(within(panel).getByRole("button", { name: "取消" }));
    await user.click(within(panel).getByRole("button", { name: "编辑反馈" }));
    expect(within(panel).getByRole("button", { name: "移除附图 1" })).toBeTruthy();
  });

  it("keeps the panel and the edit open when Esc only dismisses pinyin candidates", async () => {
    server.use(...feedbackHandlers(() => [heic]));
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    fireEvent.keyDown(within(panel).getByLabelText("新反馈内容"), { key: "Escape", isComposing: true });
    await user.click(await within(panel).findByRole("button", { name: "编辑反馈" }));
    const field = within(panel).getByRole("textbox", { name: "编辑反馈内容" });
    await user.type(field, "，还有 HEIF");
    fireEvent.keyDown(field, { key: "Escape", isComposing: true });
    expect(field).toBeInTheDocument();
    expect(field).toHaveValue("希望相册支持 HEIC，还有 HEIF");
  });

  it("frees the pasted images of an edit that closing the panel leaves behind", async () => {
    server.use(...feedbackHandlers(() => [heic]));
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    await user.click(await within(panel).findByRole("button", { name: "编辑反馈" }));
    const field = within(panel).getByRole("textbox", { name: "编辑反馈内容" });
    fireEvent.paste(field, { clipboardData: { files: [png()], types: ["Files"] } });
    await within(panel).findByRole("button", { name: "移除粘贴的图片" });
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview-1"));
  });

  it("deletes an item only after confirming", async () => {
    const deleted: string[] = [];
    server.use(
      ...feedbackHandlers(() => [upload, heic]),
      http.delete("/api/v1/feedback/{feedbackId}", ({ params, response }) => {
        deleted.push(params.feedbackId);
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    const item = (await within(panel).findByText("希望相册支持 HEIC")).closest("li")!;
    await user.click(within(item).getByRole("button", { name: "删除反馈" }));
    const confirm = within(item).getByRole("group", { name: "确认删除" });
    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(deleted).toEqual([]);
    await user.click(within(item).getByRole("button", { name: "删除反馈" }));
    await user.click(within(item).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(within(panel).queryByText("希望相册支持 HEIC")).toBeNull());
    expect(deleted).toEqual([heic.id]);
    expect(within(panel).getByRole("tab", { name: "待处理 1" })).toBeTruthy();
  });

  it("opens attached images in a viewer that Escape closes without closing the panel", async () => {
    server.use(...feedbackHandlers(() => [upload]));
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    await user.click(await within(panel).findByRole("button", { name: "查看附图 1" }));
    const viewer = screen.getByRole("dialog", { name: "查看图片" });
    expect(within(viewer).getByRole("img").getAttribute("src")).toContain("feedback-image%3Ashot");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "查看图片" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "问题反馈" })).toBeTruthy();
  });
});

describe("问题反馈的评论", () => {
  it("keeps a newer comment draft when the earlier submission returns after folding", async () => {
    const sent = deferred();
    server.use(
      ...feedbackHandlers(() => [heic]),
      http.post("/api/v1/feedback/{feedbackId}/comments", async ({ response }) => {
        await sent.promise;
        return response(201).json({ ...heic, comments: [reply] });
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    const row = within((await within(panel).findByText(heic.text)).closest("li")!);
    const toggle = row.getByRole("button", { name: "写评论" });
    await user.click(toggle);
    await user.type(row.getByLabelText("写评论内容"), reply.text);
    await user.click(row.getByRole("button", { name: "评论" }));
    await user.click(toggle);
    await user.click(toggle);
    const field = row.getByLabelText("写评论内容");
    await user.clear(field);
    await user.type(field, "下一条");
    fireEvent.paste(field, { clipboardData: { files: [png()], types: ["Files"] } });
    try {
      expect(row.getByRole("button", { name: "评论" })).toBeDisabled();
    } finally {
      await act(async () => sent.resolve());
    }
    await row.findByText(reply.text, shown);
    expect(field).toHaveValue("下一条");
    expect(row.getByText("1/3")).toBeVisible();
    expect(row.getByRole("button", { name: "评论" })).toBeEnabled();
  });

  it("opens a thread from the comment count and replies with a pasted image", async () => {
    const answered: FeedbackItem = {
      ...heic,
      comments: [
        feedbackComment("feedback-comment:new", {
          text: "1.0.2 会支持",
          images: [{ id: "feedback-image:new", contentType: "image/png", sizeBytes: 4 }],
          createdBy: "owner",
          createdAt: "2026-10-12T09:00:00Z",
        }),
      ],
    };
    const posts: Array<{ id: string; request: Request }> = [];
    server.use(
      ...feedbackHandlers(() => [heic, subtitles]),
      http.post("/api/v1/feedback/{feedbackId}/comments", ({ params, request, response }) => {
        posts.push({ id: params.feedbackId, request });
        return response(201).json(answered);
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    await user.click(within(panel).getByRole("tab", { name: "全部 2" }));

    // An item with comments shows their count; its thread opens on demand.
    const handled = within(panel).getByText("全屏字幕偏小").closest("li")!;
    expect(within(handled).queryByRole("region", { name: "评论" })).toBeNull();
    await user.click(within(handled).getByRole("button", { name: "1 条评论" }));
    const thread = within(handled).getByRole("region", { name: "评论" });
    expect(within(thread).getByText("我这边也能复现")).toBeTruthy();
    expect(
      within(thread).getByRole("button", { name: "查看评论附图 1" }).querySelector("img")?.getAttribute("src"),
    ).toBe("/api/v1/feedback/feedback%3Asubtitles/images/feedback-image%3Areply");
    // The discussion is not struck through with the handled item: the line runs
    // through the item's own text only.
    const text = within(handled).getByText("全屏字幕偏小");
    expect(struck(text)).toBe(true);
    expect(text.contains(thread)).toBe(false);
    expect(struck(within(thread).getByText("我这边也能复现"))).toBe(false);

    // An empty thread opens straight into the comment box.
    const item = within(panel).getByText("希望相册支持 HEIC").closest("li")!;
    await user.click(within(item).getByRole("button", { name: "写评论" }));
    const box = within(item).getByLabelText("写评论内容");
    expect(document.activeElement).toBe(box);
    await user.type(box, "1.0.2 会支持");
    fireEvent.paste(box, { clipboardData: { files: [png()], types: ["Files"] } });
    // A comment holds at most three images.
    fireEvent.paste(box, { clipboardData: { files: [png("a.png"), png("b.png"), png("c.png")], types: ["Files"] } });
    expect(within(item).getByRole("alert").textContent).toBe("最多添加 3 张图片");
    expect(within(item).getByText("3/3")).toBeTruthy();
    await user.click(within(item).getByRole("button", { name: "评论" }));

    expect(await within(item).findByText("1.0.2 会支持", shown)).toBeTruthy();
    expect(within(item).getByRole("button", { name: "1 条评论" })).toBeTruthy();
    expect(posts.map(({ id }) => id)).toEqual([heic.id]);
    const body = formOf(posts[0].request);
    expect(body.get("text")).toBe("1.0.2 会支持");
    expect(body.getAll("image")).toHaveLength(3);
    expect(posts[0].request.headers.get("X-CSRF-Token")).toBe("csrf-test");
    expect((within(item).getByLabelText("写评论内容") as HTMLTextAreaElement).value).toBe("");
  });

  it("lets anyone edit a comment, saving over a concurrent edit after showing it, and delete one after confirming", async () => {
    let latest: FeedbackItem = { ...subtitles };
    const edits: Array<{ ids: string[]; form: FormData }> = [];
    const deleted: string[][] = [];
    server.use(
      ...feedbackHandlers(() => [latest]),
      http.put("/api/v1/feedback/{feedbackId}/comments/{commentId}", ({ params, request, response }) => {
        edits.push({ ids: [params.feedbackId, params.commentId], form: formOf(request) });
        if (edits.length === 1) {
          latest = {
            ...subtitles,
            comments: [
              { ...reply, text: "只在全屏时出现", version: 2, updatedBy: "lin", updatedAt: "2026-10-12T09:00:00Z" },
            ],
          };
          return response(409).json(apiError("comment_changed", "feedback comment changed since it was read"));
        }
        return response(200).json({
          ...latest,
          comments: [
            {
              ...reply,
              text: "已在 1.0.2 修复",
              images: [],
              version: 3,
              updatedBy: "owner",
              updatedAt: "2026-10-12T09:01:00Z",
            },
          ],
        });
      }),
      http.delete("/api/v1/feedback/{feedbackId}/comments/{commentId}", ({ params, response }) => {
        deleted.push([params.feedbackId, params.commentId]);
        return response(200).json({ ...latest, comments: [] });
      }),
    );
    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    await user.click(within(panel).getByRole("tab", { name: "已处理 1" }));
    const item = within(panel).getByText("全屏字幕偏小").closest("li")!;
    await user.click(within(item).getByRole("button", { name: "1 条评论" }));

    // The signed-in owner edits lin's comment and drops its image.
    await user.click(within(item).getByRole("button", { name: "编辑评论" }));
    const editor = within(item).getByRole("form", { name: "编辑评论" });
    await user.click(within(editor).getByRole("button", { name: "移除附图 1" }));
    const field = within(editor).getByLabelText("编辑评论内容");
    await user.clear(field);
    await user.type(field, "已在 1.0.2 修复");
    await user.click(within(editor).getByRole("button", { name: "保存" }));
    expect(await within(editor).findByText("lin 刚刚修改了这条评论")).toBeTruthy();
    expect(within(editor).getByText("只在全屏时出现")).toBeTruthy();
    await user.click(within(editor).getByRole("button", { name: "保存" }));
    expect(await within(item).findByText("已在 1.0.2 修复", shown)).toBeTruthy();
    const comment = [subtitles.id, reply.id];
    expect(edits.map(({ ids, form }) => [...ids, form.get("version"), form.get("text"), form.getAll("keep")])).toEqual([
      [...comment, "1", "已在 1.0.2 修复", []],
      [...comment, "2", "已在 1.0.2 修复", []],
    ]);
    // The comment, not the item, shows that it was edited.
    expect(within(within(item).getByRole("region", { name: "评论" })).getByText("已编辑")).toBeTruthy();

    await user.click(within(item).getByRole("button", { name: "删除评论" }));
    const confirm = within(item).getByRole("group", { name: "确认删除评论" });
    expect(deleted).toEqual([]);
    await user.click(within(confirm).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(within(item).queryByText("已在 1.0.2 修复")).toBeNull());
    expect(deleted).toEqual([comment]);
    expect(within(item).getByRole("button", { name: "写评论" })).toBeTruthy();
  });

  it("keeps a conflicted comment draft until an explicit read confirms a newer revision", async () => {
    const newer = {
      ...reply,
      text: "服务端已经更新评论",
      images: [{ ...reply.images[0], id: "feedback-image:latest" }],
      version: 2,
    };
    const reads: number[] = [];
    const writes: FormData[] = [];
    let read: "normal" | "failed" | "stale" | "newer" = "normal";
    server.use(
      feedbackSummaryHandler(() => [subtitles]),
      http.get("/api/v1/feedback", ({ response }) => {
        if (read === "failed") {
          reads.push(503);
          return response(503).json(apiError("feedback_unavailable", "temporarily unavailable"));
        }
        if (read !== "normal") reads.push(read === "stale" ? 1 : 2);
        return response(200).json({ items: [{ ...subtitles, comments: [read === "newer" ? newer : reply] }] });
      }),
      http.put("/api/v1/feedback/{feedbackId}/comments/{commentId}", ({ request, response }) => {
        const form = formOf(request);
        writes.push(form);
        if (form.get("version") !== "2") {
          read = "failed";
          return response(409).json(apiError("comment_changed", "comment changed"));
        }
        return response(200).json({ ...subtitles, comments: [{ ...newer, text: "浏览器中的草稿", version: 3 }] });
      }),
    );

    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    await user.click(await within(panel).findByRole("tab", { name: "已处理 1" }));
    const item = within(panel).getByText(subtitles.text).closest("li")!;
    await user.click(within(item).getByRole("button", { name: "1 条评论" }));
    await user.click(within(item).getByRole("button", { name: "编辑评论" }));
    const editor = within(item).getByRole("form", { name: "编辑评论" });
    const field = within(editor).getByRole("textbox", { name: "编辑评论内容" });
    await user.clear(field);
    await user.type(field, "浏览器中的草稿");
    fireEvent.paste(field, { clipboardData: { files: [png("draft.png")], types: ["Files"] } });
    const save = within(editor).getByRole("button", { name: "保存" });
    await user.click(save);

    const retry = await within(editor).findByRole("button", { name: "核对最新版本" });
    expect(field).toHaveValue("浏览器中的草稿");
    expect(save).toBeDisabled();
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
    expect(writes.map((form) => form.get("version"))).toEqual(["1"]);

    read = "stale";
    await user.click(retry);
    await within(editor).findByRole("button", { name: "核对最新版本" });
    expect(save).toBeDisabled();
    expect(writes).toHaveLength(1);

    read = "newer";
    await user.click(within(editor).getByRole("button", { name: "核对最新版本" }));
    expect(await within(editor).findByText(newer.text)).toBeTruthy();
    expect(field).toHaveValue("浏览器中的草稿");
    expect(writes).toHaveLength(1);
    expect(reads).toEqual([503, 1, 2]);
    await user.click(save);

    expect(await within(item).findByText("浏览器中的草稿", shown)).toBeTruthy();
    expect(writes.map((form) => [form.get("version"), form.getAll("keep"), form.getAll("image").length])).toEqual([
      ["1", ["feedback-image:reply"], 1],
      ["2", ["feedback-image:latest"], 1],
    ]);
  });

  it("closes the conflicted comment editor when an authoritative retry confirms deletion", async () => {
    let read: "normal" | "failed" | "deleted" = "normal";
    const writes: string[] = [];
    server.use(
      feedbackSummaryHandler(() => [subtitles]),
      http.get("/api/v1/feedback", ({ response }) => {
        if (read === "failed") return response(503).json(apiError("feedback_unavailable", "temporarily unavailable"));
        return response(200).json({ items: [{ ...subtitles, comments: read === "deleted" ? [] : [reply] }] });
      }),
      http.put("/api/v1/feedback/{feedbackId}/comments/{commentId}", ({ request, response }) => {
        writes.push(String(formOf(request).get("version")));
        read = "failed";
        return response(409).json(apiError("comment_changed", "comment changed"));
      }),
    );

    const user = userEvent.setup();
    render(<FeedbackChannel />);
    const panel = await openPanel(user);
    await user.click(await within(panel).findByRole("tab", { name: "已处理 1" }));
    const item = within(panel).getByText(subtitles.text).closest("li")!;
    await user.click(within(item).getByRole("button", { name: "1 条评论" }));
    await user.click(within(item).getByRole("button", { name: "编辑评论" }));
    const editor = within(item).getByRole("form", { name: "编辑评论" });
    await user.type(within(editor).getByRole("textbox", { name: "编辑评论内容" }), "仍在的草稿");
    await user.click(within(editor).getByRole("button", { name: "保存" }));
    const retry = await within(editor).findByRole("button", { name: "核对最新版本" });

    read = "deleted";
    await user.click(retry);
    await waitFor(() => expect(within(item).queryByRole("form", { name: "编辑评论" })).toBeNull());
    expect(within(item).getByRole("button", { name: "写评论" })).toBeTruthy();
    expect(within(item).getByText(subtitles.text)).toBeTruthy();
    expect(writes).toEqual(["1"]);
  });
});

describe("describeTime", () => {
  const now = new Date(2026, 9, 12, 15, 30);
  it("reads like a note list", () => {
    expect(describeTime(new Date(2026, 9, 12, 15, 29, 30).toISOString(), now)).toBe("刚刚");
    expect(describeTime(new Date(2026, 9, 12, 15, 5).toISOString(), now)).toBe("25 分钟前");
    expect(describeTime(new Date(2026, 9, 12, 9, 7).toISOString(), now)).toBe("今天 09:07");
    expect(describeTime(new Date(2026, 9, 11, 22, 0).toISOString(), now)).toBe("昨天 22:00");
    expect(describeTime(new Date(2026, 2, 1, 8, 0).toISOString(), now)).toBe("3月1日");
    expect(describeTime(new Date(2025, 11, 31, 8, 0).toISOString(), now)).toBe("2025年12月31日");
  });
});

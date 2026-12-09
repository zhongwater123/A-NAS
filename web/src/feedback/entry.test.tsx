import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { feedbackHandlers, feedbackItem } from "../test/handlers/feedback";
import { formOf, http, server } from "../test/server";
import { openFeedback, useFeedbackAvailable } from "./entry";
import { FeedbackChannel } from "./FeedbackChannel";

const capture = vi.hoisted(() => ({ result: undefined as Blob | undefined }));
vi.mock("./capture", async (original) => ({
  ...(await original<typeof import("./capture")>()),
  captureDesktop: vi.fn(async () => {
    if (!capture.result) throw new Error("capture failed");
    return capture.result;
  }),
}));

const heic = feedbackItem("feedback:heic", { text: "希望相册支持 HEIC", createdAt: "2026-10-12T07:00:00Z" });

beforeEach(() => {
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
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:preview"), revokeObjectURL: vi.fn() }));
  capture.result = undefined;
});
afterEach(() => {
  vi.unstubAllGlobals();
  setSession();
});

// A 反馈 button in some window, as Venus's 作品卡 has: shown only while there
// is a panel to open.
function ElsewhereButton() {
  const available = useFeedbackAvailable();
  return available ? (
    <button type="button" onClick={(event) => openFeedback(undefined, event.currentTarget)}>
      作品反馈
    </button>
  ) : null;
}

function Desktop({ elsewhere = true }: { elsewhere?: boolean }) {
  return (
    <>
      {elsewhere && <ElsewhereButton />}
      <FeedbackChannel />
    </>
  );
}

describe("从外部打开问题反馈", () => {
  it("has nothing to open without a desktop on the page", () => {
    const { result } = renderHook(useFeedbackAvailable);
    expect(result.current).toBe(false);
    expect(openFeedback()).toBe(false);
  });

  it("opens the desktop's panel, sends with a captured image, and gives focus back to what opened it", async () => {
    const created = feedbackItem("feedback:new", { text: "作品卡封面没出来", createdAt: "2026-10-12T09:00:00Z" });
    const posts: Request[] = [];
    let items = [heic];
    server.use(
      ...feedbackHandlers(() => items),
      http.post("/api/v1/feedback", ({ request, response }) => {
        posts.push(request);
        items = [created, ...items];
        return response(201).json(created);
      }),
    );
    capture.result = new Blob(["webp"], { type: "image/webp" });
    const user = userEvent.setup();
    render(<Desktop />);

    const elsewhere = screen.getByRole("button", { name: "作品反馈" });
    // A pointer click on Safari may leave focus on another element.
    screen.getByRole("button", { name: /问题反馈/ }).focus();
    fireEvent.click(elsewhere);
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    // Nothing about where it was opened from is filled in.
    const text = within(panel).getByLabelText<HTMLTextAreaElement>("新反馈内容");
    expect(text.value).toBe("");
    await waitFor(() => expect(document.activeElement).toBe(text));

    await user.type(text, "作品卡封面没出来");
    await user.click(within(panel).getByRole("button", { name: "截取界面" }));
    expect(await within(panel).findByRole("button", { name: "查看界面截图" })).toBeTruthy();
    await user.click(within(panel).getByRole("button", { name: "提交" }));
    expect(await within(panel).findByText("作品卡封面没出来", { ignore: "textarea" })).toBeTruthy();
    expect(posts).toHaveLength(1);
    expect(formOf(posts[0]).get("text")).toBe("作品卡封面没出来");
    expect(formOf(posts[0]).getAll("image")).toHaveLength(1);

    // Asking again while it is open leaves it as it is.
    act(() => expect(openFeedback()).toBe(true));
    expect(screen.getByRole("dialog", { name: "问题反馈" })).toBe(panel);

    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    expect(screen.queryByRole("dialog", { name: "问题反馈" })).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
    // The edge button shows again, with the new count, and gets focus back
    // when it is what opened the panel.
    await user.click(screen.getByRole("button", { name: "问题反馈，2 条待处理" }));
    await user.click(within(await screen.findByRole("dialog", { name: "问题反馈" })).getByLabelText("关闭问题反馈"));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "问题反馈，2 条待处理" }));
  });

  it("focuses the edge button on closing when what opened the panel has gone", async () => {
    server.use(...feedbackHandlers(() => [heic]));
    const user = userEvent.setup();
    const page = render(<Desktop />);

    await user.click(screen.getByRole("button", { name: "作品反馈" }));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    page.rerender(<Desktop elsewhere={false} />);
    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "问题反馈，1 条待处理" }));
  });

  it("returns focus to the edge when the source window is minimized", async () => {
    server.use(...feedbackHandlers(() => [heic]));
    const user = userEvent.setup();
    const desktop = (minimized: boolean) => (
      <>
        <section hidden={minimized}>
          <ElsewhereButton />
        </section>
        <FeedbackChannel />
      </>
    );
    const page = render(desktop(false));
    await user.click(screen.getByRole("button", { name: "作品反馈" }));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    page.rerender(desktop(true));
    await user.click(within(panel).getByLabelText("关闭问题反馈"));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "问题反馈，1 条待处理" }));
  });

  it("stops answering when the desktop leaves the page", () => {
    server.use(...feedbackHandlers(() => [heic]));
    const { result } = renderHook(useFeedbackAvailable);
    const desktop = render(<FeedbackChannel />);
    expect(result.current).toBe(true);
    desktop.unmount();
    expect(result.current).toBe(false);
    expect(openFeedback()).toBe(false);
  });
});

// A 反馈 button that says what it is about, as Venus's 作品卡 and 成片页 do.
function AboutButton({ name, text, source }: { name: string; text: string; source: string }) {
  return (
    <button type="button" onClick={(event) => openFeedback({ text, source }, event.currentTarget)}>
      {name}
    </button>
  );
}

function DesktopWithWorks() {
  return (
    <>
      <AboutButton name="反馈：海边" text="海边" source="列表" />
      <AboutButton name="反馈：生日" text="生日" source="成片页" />
      <FeedbackChannel />
    </>
  );
}

describe("从外部打开问题反馈并预填", () => {
  it("starts the description with what it is about and where it was opened from, which the member can change", async () => {
    const posts: Request[] = [];
    server.use(
      ...feedbackHandlers(() => [heic]),
      http.post("/api/v1/feedback", ({ request, response }) => {
        posts.push(request);
        return response(201).json(feedbackItem("feedback:new", { text: "海边·列表\n封面没出来" }));
      }),
    );
    const user = userEvent.setup();
    render(<DesktopWithWorks />);

    await user.click(screen.getByRole("button", { name: "反馈：海边" }));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    const text = within(panel).getByLabelText<HTMLTextAreaElement>("新反馈内容");
    expect(text.value).toBe("海边·列表\n");
    // The cursor waits on the line below.
    await waitFor(() => expect(document.activeElement).toBe(text));
    expect(text.selectionStart).toBe(text.value.length);

    await user.type(text, "封面没出来");
    await user.click(within(panel).getByRole("button", { name: "提交" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(formOf(posts[0]).get("text")).toBe("海边·列表\n封面没出来");
  });

  it("keeps the newer work's text and image preview when the previous submission finishes", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const posts: string[] = [];
    server.use(
      ...feedbackHandlers(() => []),
      http.post("/api/v1/feedback", async ({ request, response }) => {
        const text = String(formOf(request).get("text")).trim();
        posts.push(text);
        await pending;
        return response(201).json(feedbackItem(`feedback:${posts.length}`, { text }));
      }),
    );
    capture.result = new Blob(["image"], { type: "image/webp" });
    const user = userEvent.setup();
    render(<DesktopWithWorks />);
    await user.click(screen.getByRole("button", { name: "反馈：海边" }));
    const panel = within(await screen.findByRole("dialog", { name: "问题反馈" }));
    const field = panel.getByLabelText<HTMLTextAreaElement>("新反馈内容");
    await user.click(panel.getByRole("button", { name: "截取界面" }));
    await panel.findByRole("button", { name: "查看界面截图" });
    const submit = panel.getByRole("button", { name: "提交" });
    await user.click(submit);
    await waitFor(() => expect(posts).toEqual(["海边·列表"]));
    await user.click(screen.getByRole("button", { name: "反馈：生日" }));
    await user.type(field, "声音太小");
    finish();
    await panel.findByText("海边·列表", { ignore: "textarea" });
    expect(field.value).toBe("生日·成片页\n声音太小");
    expect(panel.getByRole("button", { name: "查看界面截图" })).toBeTruthy();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    await user.click(submit);
    await waitFor(() => expect(field.value).toBe(""));
    expect(posts).toEqual(["海边·列表", "生日·成片页\n声音太小"]);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview");
  });

  it("lets the member clear what was filled in", async () => {
    server.use(...feedbackHandlers(() => [heic]));
    const user = userEvent.setup();
    render(<DesktopWithWorks />);

    await user.click(screen.getByRole("button", { name: "反馈：生日" }));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    const text = within(panel).getByLabelText<HTMLTextAreaElement>("新反馈内容");
    expect(text.value).toBe("生日·成片页\n");
    await user.clear(text);
    expect(text.value).toBe("");
    expect(within(panel).getByRole<HTMLButtonElement>("button", { name: "提交" }).disabled).toBe(true);
  });

  it("fills in only what is given", async () => {
    server.use(...feedbackHandlers(() => [heic]));
    render(<FeedbackChannel />);

    act(() => expect(openFeedback({ source: "成片页", text: "  " })).toBe(true));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    expect(within(panel).getByLabelText<HTMLTextAreaElement>("新反馈内容").value).toBe("成片页\n");
  });

  it("replaces what it filled in when asked about something else, until the member writes", async () => {
    server.use(...feedbackHandlers(() => [heic]));
    const user = userEvent.setup();
    render(<DesktopWithWorks />);

    await user.click(screen.getByRole("button", { name: "反馈：海边" }));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    const text = within(panel).getByLabelText<HTMLTextAreaElement>("新反馈内容");
    expect(text.value).toBe("海边·列表\n");

    // Open, untouched: the other 作品 takes its place.
    await user.click(screen.getByRole("button", { name: "反馈：生日" }));
    expect(screen.getByRole("dialog", { name: "问题反馈" })).toBe(panel);
    expect(text.value).toBe("生日·成片页\n");

    // Closed with the fill still untouched, then asked about another.
    await user.click(within(panel).getByRole("button", { name: "关闭问题反馈" }));
    await user.click(screen.getByRole("button", { name: "反馈：海边" }));
    const reopened = await screen.findByRole("dialog", { name: "问题反馈" });
    const again = within(reopened).getByLabelText<HTMLTextAreaElement>("新反馈内容");
    expect(again.value).toBe("海边·列表\n");

    // Once the member has written, nothing is overwritten, open or closed.
    await user.type(again, "封面没出来");
    await user.click(screen.getByRole("button", { name: "反馈：生日" }));
    expect(again.value).toBe("海边·列表\n封面没出来");
    await user.click(within(reopened).getByRole("button", { name: "关闭问题反馈" }));
    await user.click(screen.getByRole("button", { name: "反馈：生日" }));
    const third = await screen.findByRole("dialog", { name: "问题反馈" });
    expect(within(third).getByLabelText<HTMLTextAreaElement>("新反馈内容").value).toBe("海边·列表\n封面没出来");
  });

  it("keeps a draft the member wrote before it was asked about a 作品", async () => {
    server.use(...feedbackHandlers(() => [heic]));
    const user = userEvent.setup();
    render(<DesktopWithWorks />);

    await user.click(await screen.findByRole("button", { name: "问题反馈，1 条待处理" }));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    const text = within(panel).getByLabelText<HTMLTextAreaElement>("新反馈内容");
    await user.type(text, "相册很慢");
    await user.click(screen.getByRole("button", { name: "反馈：海边" }));
    expect(text.value).toBe("相册很慢");
  });

  it("opens without filling anything in when called without what it is about", async () => {
    server.use(...feedbackHandlers(() => [heic]));
    render(<FeedbackChannel />);

    act(() => expect(openFeedback({})).toBe(true));
    const panel = await screen.findByRole("dialog", { name: "问题反馈" });
    expect(within(panel).getByLabelText<HTMLTextAreaElement>("新反馈内容").value).toBe("");
  });
});

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { feedbackHandlers, feedbackItem } from "../test/handlers/feedback";
import { server } from "../test/server";

const heic = feedbackItem("feedback:heic", { text: "希望相册支持 HEIC" });
const button = { name: "问题反馈，1 条待处理" };

// The panel's code loads the first time it opens (FeedbackChannel.tsx). Each
// test stands in for that download and imports the channel afresh, since
// React keeps a loaded or failed panel for as long as the page lives.
async function showChannel(load: (original: () => Promise<unknown>) => Promise<unknown>) {
  vi.doMock("./FeedbackPanel", load);
  vi.resetModules();
  const { FeedbackChannel } = await import("./FeedbackChannel");
  server.use(...feedbackHandlers(() => [heic]));
  render(<FeedbackChannel />);
  return screen.findByRole("button", button);
}

afterEach(() => {
  vi.doUnmock("./FeedbackPanel");
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("问题反馈的面板按需加载", () => {
  it("downloads the panel when it first opens, and keeps the button busy meanwhile", async () => {
    const download = deferred();
    let requested = 0;
    const closed = await showChannel(async (original) => {
      requested += 1;
      await download.promise;
      return original();
    });
    expect(requested).toBe(0);
    await userEvent.click(closed);
    expect(requested).toBe(1);
    expect(screen.getByRole("button", button)).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("dialog")).toBeNull();

    download.resolve();
    const panel = within(await screen.findByRole("dialog", { name: "问题反馈" }));
    expect(screen.queryByRole("button", button)).toBeNull();
    // Code that arrives after the click shows the panel from one of React's
    // tasks, and the effect that focuses the composer runs in a later one.
    await waitFor(() => expect(panel.getByLabelText("新反馈内容")).toHaveFocus());
    await panel.findByText(heic.text);
  });

  it("says where the panel would be that it did not load, until the page reloads", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const closed = await showChannel(async () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });
    await userEvent.click(closed);
    const missing = within(await screen.findByRole("dialog", { name: "问题反馈" }));
    missing.getByRole("heading", { name: "问题反馈没有加载出来" });
    missing.getByRole("button", { name: "重新载入页面" });
    const close = missing.getByRole("button", { name: "关闭" });
    await waitFor(() => expect(close).toHaveFocus());
    expect(logged).toHaveBeenCalledWith("A-NAS feedback panel did not load", expect.anything());

    await userEvent.click(close);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", button)).toHaveFocus();
    await userEvent.click(screen.getByRole("button", button));
    screen.getByRole("heading", { name: "问题反馈没有加载出来" });
  });
});

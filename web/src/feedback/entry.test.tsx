import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { openFeedback, useFeedbackAvailable } from "./entry";
import { FeedbackChannel } from "./FeedbackChannel";
import { openPanel, press, serve, setupFeedback, showPanel } from "./testFeedback";

setupFeedback();

// open answers for a window that asks for the panel, about a 作品 or not.
const open = (...about: Parameters<typeof openFeedback>) =>
  act(async () => {
    expect(openFeedback(...about)).toBe(true);
  });
const draft = () => screen.findByLabelText<HTMLTextAreaElement>("新反馈内容");

describe("从外部打开问题反馈", () => {
  it("is possible only while a desktop is on the page", () => {
    serve([]);
    const { result } = renderHook(useFeedbackAvailable);
    expect(result.current).toBe(false);
    expect(openFeedback()).toBe(false);
    const desktop = render(<FeedbackChannel />);
    expect(result.current).toBe(true);
    desktop.unmount();
    expect(result.current).toBe(false);
    expect(openFeedback()).toBe(false);
  });

  it.each([
    { source: "is still there", after: <section />, focused: "作品反馈" },
    { source: "has gone", after: null, focused: "问题反馈" },
    { source: "is in a minimized window", after: <section hidden />, focused: "问题反馈" },
  ])("gives the focus back on closing when what opened it $source", async ({ after, focused }) => {
    serve([]);
    const desktop = (source: typeof after) => (
      <>
        {source && (
          <section {...source.props}>
            <button type="button" onClick={(event) => openFeedback(undefined, event.currentTarget)}>
              作品反馈
            </button>
          </section>
        )}
        <FeedbackChannel />
      </>
    );
    const page = render(desktop(<section />));
    // A pointer click on Safari may leave focus on another element.
    fireEvent.click(screen.getByRole("button", { name: "作品反馈" }));
    const field = await draft();
    await waitFor(() => expect(field).toHaveFocus());
    page.rerender(desktop(after));
    await press(screen, "关闭问题反馈");
    expect(screen.getByRole("button", { name: focused })).toHaveFocus();
  });

  it.each([
    { about: { text: "海边", source: "列表" }, filled: "海边·列表\n" },
    { about: { text: "  ", source: "成片页" }, filled: "成片页\n" },
    { about: {}, filled: "" },
  ])("starts the description with what it is about: $filled", async ({ about, filled }) => {
    serve([]);
    render(<FeedbackChannel />);
    await open(about);
    const field = await draft();
    expect(field).toHaveValue(filled);
    // The cursor waits on the line below.
    await waitFor(() => expect(field).toHaveFocus());
    expect(field.selectionStart).toBe(filled.length);
  });

  it("replaces what it filled in when asked about something else, until the member writes", async () => {
    const [seaside, birthday] = [{ text: "海边" }, { text: "生日" }];
    const panel = await showPanel([]);
    await open(seaside);
    expect(await draft()).toHaveValue("海边\n");
    await open(birthday);
    expect(await draft()).toHaveValue("生日\n");
    await press(panel, "关闭问题反馈");
    await open(seaside);
    expect(await draft()).toHaveValue("海边\n");

    await userEvent.type(await draft(), "封面没出来");
    await open(birthday);
    expect(await draft()).toHaveValue("海边\n封面没出来");
    await press(screen, "关闭问题反馈");
    await open(birthday);
    expect(await draft()).toHaveValue("海边\n封面没出来");
    await press(screen, "关闭问题反馈");
    await openPanel();
    expect(await draft()).toHaveValue("海边\n封面没出来");
  });
});

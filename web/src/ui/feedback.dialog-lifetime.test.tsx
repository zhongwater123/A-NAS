import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useDialogs } from "./feedback";

function fixture() {
  let dialogs!: ReturnType<typeof useDialogs>;
  function Window() {
    dialogs = useDialogs();
    return (
      <div>
        <button type="button">Window control</button>
        {dialogs.dialog}
      </div>
    );
  }
  render(<Window />);
  return () => dialogs;
}

const first = { title: "First prompt", label: "Name", value: "One" };
const second = { title: "Second prompt", label: "Name", value: "Two" };
const question = { title: "Question", message: "Choose an option", confirm: "Yes" };

describe("replacement of a window dialog", () => {
  it("settles the displaced prompt and gives the replacement its own initial value", async () => {
    const dialogs = fixture();
    const old = vi.fn();
    const fresh = vi.fn();
    const opener = screen.getByRole("button", { name: "Window control" });
    act(() => opener.focus());
    act(() => void dialogs().prompt(first).then(old));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Old draft" } });
    await act(async () => void dialogs().prompt(second).then(fresh));
    expect(old).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(screen.getByRole("dialog", { name: second.title })).toBeTruthy();
    expect(screen.getByRole("textbox")).toHaveValue("Two");
    expect(screen.getByRole("textbox")).toHaveFocus();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "确定" })));
    expect(fresh).toHaveBeenCalledExactlyOnceWith("Two");
    expect(opener).toHaveFocus();
  });

  it("initializes a replacement prompt rather than keeping the previous draft", async () => {
    const dialogs = fixture();
    act(() => void dialogs().prompt(first));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Old draft" } });
    act(() => void dialogs().prompt({ ...second, selection: [0, 1] }));
    const field = screen.getByRole("textbox") as HTMLInputElement;
    expect(field).toHaveValue("Two");
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(1);
    expect(field).toHaveFocus();
  });

  it("cancels a confirm replaced by a prompt in one render", async () => {
    const dialogs = fixture();
    const old = vi.fn();
    const fresh = vi.fn();
    await act(async () => {
      void dialogs().confirm(question).then(old);
      void dialogs().prompt(second).then(fresh);
    });
    expect(old).toHaveBeenCalledExactlyOnceWith(false);
    expect(screen.getByRole("textbox")).toHaveValue("Two");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "取消" })));
    expect(fresh).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("settles a prompt replaced by a confirm without forwarding its draft", async () => {
    const dialogs = fixture();
    const old = vi.fn();
    const fresh = vi.fn();
    act(() => void dialogs().prompt(first).then(old));
    await act(async () => void dialogs().confirm(question).then(fresh));
    expect(old).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(screen.queryByRole("textbox")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Yes" })));
    expect(fresh).toHaveBeenCalledExactlyOnceWith(true);
  });
});

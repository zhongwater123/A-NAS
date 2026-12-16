import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { useDialogs } from "./feedback";
import { Modal, ModalClose } from "./modal";

// Window stands in for a window that opens one dialog with a text in it.
function Window({ busy, onClose, initial = "" }: { busy?: boolean; onClose: () => void; initial?: string }) {
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(initial);
  const { dialog, prompt } = useDialogs();
  return (
    <div ref={root}>
      <button type="button" onClick={() => setOpen(true)}>
        写
      </button>
      {open && (
        <Modal
          title="写点什么"
          container={root}
          busy={busy}
          dirty={text !== initial}
          onClose={onClose}
          footer={
            <>
              <button type="button" onClick={() => void prompt({ title: "改个名字", label: "名字", confirm: "好" })}>
                改名
              </button>
              <ModalClose>取消</ModalClose>
            </>
          }
        >
          <textarea aria-label="正文" value={text} onChange={(event) => setText(event.target.value)} />
        </Modal>
      )}
      {dialog}
    </div>
  );
}

// opened opens the dialog in a window already on the screen, as the app does.
async function opened(props: Parameters<typeof Window>[0]) {
  const view = render(<Window {...props} />);
  await userEvent.click(screen.getByRole("button", { name: "写" }));
  const dialog = await screen.findByRole("dialog", { name: "写点什么" });
  return { view, dialog, field: within(dialog).getByRole("textbox", { name: "正文" }) };
}

const backdrop = (dialog: HTMLElement) => dialog.previousElementSibling as HTMLElement;

const ways: [string, (dialog: HTMLElement) => unknown][] = [
  ["a press beside it", (dialog) => fireEvent.pointerDown(backdrop(dialog))],
  ["Escape", () => userEvent.keyboard("{Escape}")],
  ["the ×", (dialog) => userEvent.click(within(dialog).getByRole("button", { name: "关闭" }))],
  ["取消", (dialog) => userEvent.click(within(dialog).getByRole("button", { name: "取消" }))],
];

describe("Modal", () => {
  it.each(ways)("closes at once on %s while nothing was entered", async (_, close) => {
    const onClose = vi.fn();
    const { dialog } = await opened({ onClose, initial: "已有的" });
    await close(dialog);
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it.each(ways)("asks before %s gives up what was entered", async (_, close) => {
    const onClose = vi.fn();
    const { dialog, field } = await opened({ onClose });
    await userEvent.type(field, "写了一大段");

    await close(dialog);
    const question = await screen.findByRole("alertdialog", { name: "放弃未保存的内容？" });
    expect(onClose).not.toHaveBeenCalled();
    const stay = within(question).getByRole("button", { name: "继续编辑" });
    await waitFor(() => expect(stay).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    // Typing goes on where it was, whichever way the dialog was being closed.
    await waitFor(() => expect(field).toHaveFocus());
    await userEvent.keyboard("，没写完");
    expect(field).toHaveValue("写了一大段，没写完");

    await close(dialog);
    await userEvent.click(await screen.findByRole("button", { name: "放弃" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("puts only the question away on Escape", async () => {
    const onClose = vi.fn();
    const { field } = await opened({ onClose });
    await userEvent.type(field, "第一句");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByRole("button", { name: "继续编辑" })).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getByRole("dialog", { name: "写点什么" })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("leaves Escape to the input method and to a dialog opened over it", async () => {
    const onClose = vi.fn();
    const { field } = await opened({ onClose });
    fireEvent.keyDown(field, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "改名" }));
    await userEvent.type(await screen.findByRole("textbox", { name: "名字" }), "新名字{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "改个名字" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "写点什么" })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("neither closes nor asks while it is busy", async () => {
    const onClose = vi.fn();
    const { view, dialog, field } = await opened({ onClose });
    await userEvent.type(field, "正在保存的");
    view.rerender(<Window onClose={onClose} busy />);
    fireEvent.pointerDown(backdrop(dialog));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});

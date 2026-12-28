import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { Modal } from "./modal";

function Editor({ onClose }: { onClose: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <div ref={root}>
      <button type="button" onClick={() => setOpen(true)}>
        写
      </button>
      <div role="dialog" aria-label="查找">
        <input aria-label="另一个对话框" />
      </div>
      {open && (
        <Modal title="编辑" container={root} dirty onClose={onClose}>
          <input aria-label="标题" />
          <textarea aria-label="正文" />
        </Modal>
      )}
    </div>
  );
}

async function asking() {
  const user = userEvent.setup();
  const onClose = vi.fn();
  render(
    <>
      <Editor onClose={onClose} />
      <input aria-label="另一个窗口" />
    </>,
  );
  await user.click(screen.getByRole("button", { name: "写" }));
  const field = await screen.findByRole("textbox", { name: "正文" });
  await user.type(field, "第一句{Escape}");
  const stay = await screen.findByRole("button", { name: "继续编辑" });
  await waitFor(() => expect(stay).toHaveFocus());
  return { user, field, stay, onClose };
}

describe("Escape at the unsaved changes question", () => {
  it.each(["另一个窗口", "另一个对话框"])("keeps the question and leaves focus in %s", async (name) => {
    const { user, stay, onClose } = await asking();
    const other = screen.getByRole("textbox", { name });
    await user.click(other);
    await user.keyboard("{Escape}");
    expect(stay).toBeInTheDocument();
    expect(other).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])("ignores input method Escape %j", async (keys) => {
    const { stay, onClose } = await asking();
    fireEvent.keyDown(stay, { key: "Escape", ...keys });
    expect(stay).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each(["question", "body"])("resumes editing the last field on Escape from the %s", async (from) => {
    const { user, field, stay, onClose } = await asking();
    if (from === "body") stay.blur();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(field).toHaveFocus());
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await user.keyboard("，第二句");
    expect(field).toHaveValue("第一句，第二句");
    expect(onClose).not.toHaveBeenCalled();
  });
});

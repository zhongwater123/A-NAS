import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, onTestFinished, vi } from "vitest";

import { filesHandlers, folder, ownSpace } from "../test/handlers/files";
import { server } from "../test/server";
import { SourcesDialog } from "./SourcesDialog";

// #1243 and #1280: the window's session check and the read of the current settings.
// Without a window the shared dialog opens on the page.
const windowProps = { sessionActive: () => true, onObserve: async () => undefined, container: { current: null } };

it("goes back from the folder picker on Escape without discarding the source draft", async () => {
  const selected = folder("专辑 A", { spaceId: ownSpace.id });
  server.use(...filesHandlers({ spaces: [ownSpace], entries: [selected] }));
  const close = vi.fn();
  const save = vi.fn(async () => {});
  const user = userEvent.setup();
  render(<SourcesDialog {...windowProps} sources={{ custom: false, items: [] }} onSave={save} onClose={close} />);
  const editor = within(screen.getByRole("dialog", { name: "音乐文件夹" }));
  await user.click(editor.getByRole("radio", { name: /只整理指定的文件夹/ }));
  await user.click(editor.getByRole("button", { name: "添加文件夹" }));
  await user.click(await editor.findByRole("button", { name: "个人空间" }));
  await user.click(await editor.findByRole("button", { name: "专辑 A" }));
  await user.click(editor.getByRole("button", { name: "选择“专辑 A”" }));
  expect(editor.getByText("专辑 A", { exact: true })).toBeInTheDocument();
  await user.click(editor.getByRole("button", { name: "添加文件夹" }));
  const back = editor.getByRole("button", { name: "返回" });
  expect(back).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(close).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(editor.getByText("专辑 A", { exact: true })).toBeInTheDocument();
  expect(editor.getByRole("button", { name: "添加文件夹" })).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(close).toHaveBeenCalledTimes(1);
});

it("stays open on Escape from another window or while the input method is composing", () => {
  const close = vi.fn();
  const music = document.createElement("section");
  document.body.append(music);
  onTestFinished(() => music.remove());
  render(
    <>
      <input aria-label="其他窗口" />
      <SourcesDialog
        {...windowProps}
        container={{ current: music }}
        sources={{ custom: true, items: [] }}
        onSave={async () => {}}
        onClose={close}
      />
    </>,
  );
  const other = screen.getByRole("textbox", { name: "其他窗口" });
  const add = screen.getByRole("button", { name: "添加文件夹" });
  expect(music).toContainElement(add);
  other.focus();
  fireEvent.keyDown(other, { key: "Escape" });
  add.focus();
  fireEvent.keyDown(add, { key: "Escape", isComposing: true });
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "音乐文件夹" })).toBeInTheDocument();
});

it("returns keyboard focus to the connected opener on close", async () => {
  function Window() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          编辑来源
        </button>
        {open && (
          <SourcesDialog
            {...windowProps}
            sources={{ custom: true, items: [] }}
            onSave={async () => {}}
            onClose={() => setOpen(false)}
          />
        )}
      </>
    );
  }
  const user = userEvent.setup();
  render(<Window />);
  const opener = screen.getByRole("button", { name: "编辑来源" });
  await user.click(opener);
  expect(screen.getByRole("dialog", { name: "音乐文件夹" })).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "音乐文件夹" })).not.toBeInTheDocument();
  expect(opener).toHaveFocus();
});

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { finishExitAnimation } from "../test/animation";
import { type FilePicker, FileUploadControl } from "./FileUploadControl";

describe("FileUploadControl", () => {
  function setup() {
    const onUpload = vi.fn();
    const user = userEvent.setup();
    function Harness() {
      const [open, setOpen] = useState(false);
      const pickerRef = useRef<FilePicker>(null);
      return (
        <FileUploadControl
          enabled
          menuOpen={open}
          onMenuOpen={setOpen}
          onBeforePick={() => undefined}
          onUpload={onUpload}
          pickerRef={pickerRef}
        />
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "上传到当前目录" });
    const fileInput = screen.getByLabelText<HTMLInputElement>("选择要上传的文件");
    const folderInput = screen.getByLabelText<HTMLInputElement>("选择要上传的文件夹");
    const openFile = vi.spyOn(fileInput, "click").mockImplementation(() => undefined);
    const openFolder = vi.spyOn(folderInput, "click").mockImplementation(() => undefined);
    return { user, trigger, fileInput, folderInput, openFile, openFolder, onUpload };
  }

  it("moves focus through the upload choices and returns it on Escape", async () => {
    const { user, trigger, openFile, openFolder, onUpload } = setup();
    trigger.focus();
    await user.keyboard("{Enter}");
    const file = await screen.findByRole("menuitem", { name: /^上传文件(?!夹)/ });
    const folder = screen.getByRole("menuitem", { name: /^上传文件夹/ });
    await waitFor(() => expect(file).toHaveFocus());
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(folder).toHaveFocus());
    const menu = screen.getByRole("menu");
    await user.keyboard("{Escape}");
    finishExitAnimation(menu);
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(openFile).not.toHaveBeenCalled();
    expect(openFolder).not.toHaveBeenCalled();
    expect(onUpload).not.toHaveBeenCalled();
  });

  it("keeps the scrim mounted through a pointer press and dismisses on click", async () => {
    const { user, trigger, openFile, openFolder, onUpload } = setup();
    await user.click(trigger);
    const scrim = await screen.findByRole("button", { name: "关闭上传菜单" });
    await user.pointer({ keys: "[MouseLeft>]", target: scrim });
    const menu = screen.getByRole("menu");
    expect(menu).toBeInTheDocument();
    await user.pointer({ keys: "[/MouseLeft]", target: scrim });
    finishExitAnimation(menu);
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(openFile).not.toHaveBeenCalled();
    expect(openFolder).not.toHaveBeenCalled();
    expect(onUpload).not.toHaveBeenCalled();
  });

  it("opens the folder chooser once by keyboard and reports only the selected files", async () => {
    const { user, trigger, folderInput, openFile, openFolder, onUpload } = setup();
    trigger.focus();
    await user.keyboard("{Enter}");
    const fileOption = await screen.findByRole("menuitem", { name: /^上传文件(?!夹)/ });
    await waitFor(() => expect(fileOption).toHaveFocus());
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(screen.getByRole("menuitem", { name: /^上传文件夹/ })).toHaveFocus());
    await user.keyboard("{Enter}");
    expect(openFolder).toHaveBeenCalledTimes(1);
    expect(openFile).not.toHaveBeenCalled();
    expect(onUpload).not.toHaveBeenCalled();
    expect(folderInput).toHaveAttribute("webkitdirectory");
    const file = new File(["content"], "check.txt");
    Object.defineProperty(file, "webkitRelativePath", { value: "choose/nested/check.txt" });
    fireEvent.change(folderInput, { target: { files: [file] } });
    expect(onUpload).toHaveBeenCalledExactlyOnceWith([{ file, directories: ["choose", "nested"] }]);
  });

  it("opens the file chooser from a pointer selection without queuing a write", async () => {
    const { user, trigger, fileInput, openFile, openFolder, onUpload } = setup();
    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: /^上传文件(?!夹)/ }));
    expect(openFile).toHaveBeenCalledTimes(1);
    expect(openFolder).not.toHaveBeenCalled();
    expect(onUpload).not.toHaveBeenCalled();
    expect(fileInput).toHaveAttribute("multiple");
    expect(fileInput).not.toHaveAttribute("webkitdirectory");
    const file = new File(["content"], "check.txt");
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(onUpload).toHaveBeenCalledExactlyOnceWith([{ file, directories: [] }]);
  });
});

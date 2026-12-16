import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";

import { ConfirmDialog } from "./ConfirmDialog";
import { WindowRoot } from "./windowRoot";

function Window({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  return (
    <div ref={root}>
      <WindowRoot.Provider value={root}>
        <ConfirmDialog
          title="删除作品"
          message={
            <>
              <span>删除「11-02·1天」？</span>
              <span>删除后不能恢复</span>
            </>
          }
          confirm="删除"
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
      </WindowRoot.Provider>
    </div>
  );
}

describe("ConfirmDialog", () => {
  it("runs only onConfirm when the member confirms", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<Window onConfirm={onConfirm} onCancel={onCancel} />);
    await userEvent.click(await screen.findByRole("button", { name: "删除" }));
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("runs only onCancel when the member cancels, by the button, × or Escape", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<Window onConfirm={onConfirm} onCancel={onCancel} />);
    await userEvent.click(await screen.findByRole("button", { name: "取消" }));
    await userEvent.click(screen.getByRole("button", { name: "关闭" }));
    await userEvent.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(3);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("is named by its head and described by the message's lines (PRD A.1)", async () => {
    render(<Window onConfirm={vi.fn()} onCancel={vi.fn()} />);
    const dialog = await screen.findByRole("alertdialog", { name: "删除作品" });
    // Each line is read on its own.
    expect(dialog).toHaveAccessibleDescription("删除「11-02·1天」？ 删除后不能恢复");
    // It opens with the focus on 取消, not on × or the dangerous button.
    expect(screen.getByRole("button", { name: "取消" })).toHaveFocus();
  });
});

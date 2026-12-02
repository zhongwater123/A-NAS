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
          message="删除后不能恢复"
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

  it("runs only onCancel when the member cancels, by the button or Escape", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<Window onConfirm={onConfirm} onCancel={onCancel} />);
    await userEvent.click(await screen.findByRole("button", { name: "取消" }));
    await userEvent.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

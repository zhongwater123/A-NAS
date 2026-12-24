import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { FileStatusBar } from "./FileStatusBar";
import type { FileBrowserItem } from "./model";

const store = vi.hoisted(() => ({
  uploads: [{ target: { spaceId: "synthetic" }, phase: "running", size: 100, transferred: 10 }],
}));
vi.mock("../transfers/store", () => ({ useTransfers: () => store }));

it("keeps directory totals during upload progress and updates them when the shown entries change", () => {
  const reads = vi.fn();
  const item = (kind: FileBrowserItem["kind"], sizeBytes: number): FileBrowserItem => ({
    id: kind,
    name: kind,
    get kind() {
      reads();
      return kind;
    },
    type: "",
    detail: "",
    modifiedAt: "",
    sizeBytes,
  });
  const shown = [item("file", 1024), item("directory", 200), item("resource", 300)];
  const open = vi.fn();
  const props = {
    shown,
    total: 4,
    filtered: true,
    spaceID: "synthetic",
    view: "list" as const,
    preparingDownloads: 0,
    onOpenTransfers: open,
  };
  const { rerender } = render(<FileStatusBar {...props} />);
  expect(screen.getByText("1 个快捷方式，1 个文件夹，1 个文件")).toBeVisible();
  expect(screen.getByText("已筛选 3/4 项")).toBeVisible();
  const bytes = screen.getByText(/^文件共 /).textContent;
  expect(reads).toHaveBeenCalled();
  reads.mockClear();
  store.uploads[0].transferred = 60;
  rerender(<FileStatusBar {...props} />);
  expect(reads).not.toHaveBeenCalled();
  expect(screen.getByText(/^文件共 /).textContent).toBe(bytes);
  fireEvent.click(screen.getByRole("button", { name: /已完成 60%/ }));
  expect(open).toHaveBeenCalledOnce();
  rerender(<FileStatusBar {...props} shown={[shown[1]]} />);
  expect(screen.getByText("1 个文件夹")).toBeVisible();
  expect(screen.getByText("已筛选 1/4 项")).toBeVisible();
  expect(screen.queryByText(/^文件共 /)).not.toBeInTheDocument();
});

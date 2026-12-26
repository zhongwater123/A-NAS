import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import { FileStatusBar } from "./FileStatusBar";

const store = vi.hoisted(() => ({
  uploads: [] as { target: { spaceId: string }; phase: string; size: number; transferred: number }[],
}));
vi.mock("../transfers/store", () => ({ useTransfers: () => store }));

beforeEach(() => {
  store.uploads = [
    { target: { spaceId: "synthetic" }, phase: "running", size: 100, transferred: 50 },
    { target: { spaceId: "synthetic" }, phase: "queued", size: 100, transferred: 0 },
    { target: { spaceId: "synthetic" }, phase: "conflict", size: 100, transferred: 0 },
    { target: { spaceId: "elsewhere" }, phase: "waiting", size: 100, transferred: 100 },
  ];
});

it("counts only uploads needing attention in the shown space, then resumes the total and progress", () => {
  const open = vi.fn();
  const props = {
    shown: [
      { id: "example", name: "example", kind: "file" as const, type: "", detail: "", modifiedAt: "", sizeBytes: 1024 },
    ],
    total: 2,
    filtered: true,
    spaceID: "synthetic",
    view: "list" as const,
    preparingDownloads: 0,
    onOpenTransfers: open,
  };
  const { rerender } = render(<FileStatusBar {...props} />);
  expect(screen.getByText("1 个文件")).toBeVisible();
  expect(screen.getByText("已筛选 1/2 项")).toBeVisible();
  expect(screen.getByText("1 个需处理")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "1 个上传需要处理，本空间上传总进度 17%，在传输中心查看" }));
  expect(open).toHaveBeenCalledOnce();
  store.uploads[2].phase = "running";
  store.uploads[2].transferred = 100;
  rerender(<FileStatusBar {...props} />);
  expect(screen.getByText("上传 3 · 50%")).toBeVisible();
  expect(screen.getByRole("button", { name: "正在上传 3 个文件，已完成 50%，在传输中心查看" })).toBeVisible();
  expect(screen.getByText("1 个文件")).toBeVisible();
});

it("does not show an upload chip for only other-space or terminal records", () => {
  store.uploads = [
    { target: { spaceId: "synthetic" }, phase: "done", size: 100, transferred: 100 },
    { target: { spaceId: "elsewhere" }, phase: "waiting", size: 100, transferred: 10 },
  ];
  render(
    <FileStatusBar
      shown={[]}
      total={0}
      filtered={false}
      spaceID="synthetic"
      view="list"
      preparingDownloads={0}
      onOpenTransfers={vi.fn()}
    />,
  );
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  expect(screen.getByText("0 个项目")).toBeVisible();
});

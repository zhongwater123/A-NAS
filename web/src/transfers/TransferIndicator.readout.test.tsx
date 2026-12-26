import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import { TransferIndicator } from "./TransferNotices";

const snapshot = vi.hoisted(() => ({
  uploads: [],
  server: [],
  external: [] as { key: string; name: string; size: number; progress: number; phase: string; createdAt: number }[],
  holds: [] as string[],
  rates: { upload: 0, download: 0, batches: {} },
}));
vi.mock("./store", () => ({
  useTransfers: () => snapshot,
  transferStore: {},
  unfinishedPhases: [],
  unknownOutcome: vi.fn(),
}));
vi.mock("./announcedElsewhere", () => ({ claimOf: vi.fn(), useClaims: vi.fn() }));
vi.mock("../api/errorMessages", () => ({ errorCodeText: vi.fn() }));

function item(name: string, phase: string, progress: number) {
  return { key: name, name, phase, progress, size: 100, createdAt: 0 };
}

beforeEach(() => {
  snapshot.external = [];
  snapshot.holds = [];
});

it("announces actionable count and aggregate progress for mixed work", () => {
  snapshot.external = [item("first", "running", 0.5), item("second", "conflict", 0)];
  const open = vi.fn();
  render(<TransferIndicator onOpen={open} />);
  expect(screen.getByText("1 个需处理")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /正在上传 first.*1 个需处理.*25%/ }));
  expect(open).toHaveBeenCalledOnce();
});

it("describes non-running upload status rather than active upload", () => {
  snapshot.external = [item("paused-example", "paused", 0.3)];
  const { unmount } = render(<TransferIndicator onOpen={vi.fn()} />);
  expect(screen.getByRole("button", { name: /上传 paused-example.*已暂停.*30%/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: /正在上传/ })).not.toBeInTheDocument();
  unmount();
  snapshot.external = [item("failed-example", "failed", 0.2)];
  render(<TransferIndicator onOpen={vi.fn()} />);
  expect(screen.getByRole("button", { name: /上传 failed-example.*失败.*1 个需处理.*0%/ })).toBeVisible();
});

it("preserves ordinary running progress and existing hold fallback", () => {
  snapshot.external = [item("normal", "running", 0.45)];
  const { unmount } = render(<TransferIndicator onOpen={vi.fn()} />);
  expect(screen.getByRole("button", { name: /正在上传 normal，已完成 45%/ })).toBeVisible();
  unmount();
  snapshot.holds = ["offline", "space"];
  render(<TransferIndicator onOpen={vi.fn()} />);
  expect(screen.getByText("2 个需处理")).toBeVisible();
  expect(screen.getByRole("button", { name: /2 个需处理.*45%/ })).toBeVisible();
});

it("names the queued lead and announces exact conflict count before progress", () => {
  snapshot.external = [item("first", "queued", 0), item("second", "queued", 0)];
  const { unmount } = render(<TransferIndicator onOpen={vi.fn()} />);
  expect(screen.getByRole("button", { name: "传输中心：上传 first（等待中） 等 2 个任务，已完成 0%" })).toBeVisible();
  unmount();
  snapshot.external = [item("first", "conflict", 0), item("second", "running", 0)];
  render(<TransferIndicator onOpen={vi.fn()} />);
  expect(
    screen.getByRole("button", { name: "传输中心：正在上传 second 等 2 个任务，1 个需处理，总进度 0%" }),
  ).toBeVisible();
});

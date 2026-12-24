import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import type { LocalUpload, TransferSnapshot, UploadTarget } from "./store";

let snapshot: TransferSnapshot;
vi.mock("./store", () => ({
  useTransfers: () => snapshot,
  unfinishedPhases: ["queued", "running", "paused", "waiting", "conflict", "canceling"],
  unknownOutcome: () => false,
  transferStore: {},
}));
vi.mock("./announcedElsewhere", () => ({ useClaims: () => 0, claimOf: () => undefined }));

import { TransferToasts } from "./TransferNotices";

it("keeps completion notices in batch order across ordinary progress snapshots", () => {
  vi.useFakeTimers();
  try {
    const target: UploadTarget = { spaceId: "synthetic", spaceKind: "shared", parentId: "", folders: [] };
    const batches = ["first", "second", "third"].map((id) => ({
      id,
      target: { ...target, label: id },
      createdAt: 0,
    }));
    const file = new File(["x"], "sample.txt");
    const item = (batch: string, name: string): LocalUpload => ({
      key: name,
      batch,
      file,
      name,
      directories: [],
      size: 1,
      target,
      conflict: "ask",
      phase: "running",
      transferred: 0,
      speed: 0,
      createdAt: 0,
    });
    snapshot = {
      batches,
      uploads: [item("second", "b1"), item("first", "a1"), item("third", "c1"), item("first", "a2")],
      external: [],
      server: [],
      holds: [],
      rates: { upload: 0, download: 0, batches: {} },
      loaded: true,
      listError: false,
    };
    const onOpen = vi.fn();
    const view = render(<TransferToasts hidden={false} onOpen={onOpen} />);
    expect(screen.queryByRole("status")).toBeNull();

    snapshot = { ...snapshot, uploads: snapshot.uploads.map((upload) => ({ ...upload, transferred: 1 })) };
    view.rerender(<TransferToasts hidden={false} onOpen={onOpen} />);
    expect(screen.queryByRole("status")).toBeNull();

    snapshot = {
      ...snapshot,
      uploads: snapshot.uploads.map((upload) =>
        upload.batch === "third" ? upload : { ...upload, phase: "completed" },
      ),
    };
    view.rerender(<TransferToasts hidden={false} onOpen={onOpen} />);
    expect(screen.getByText("已上传 2 个文件")).toBeVisible();
    expect(screen.getByText("保存在 first。")).toBeVisible();
    act(() => vi.advanceTimersByTime(6000));
    expect(screen.getByText("已上传 1 个文件")).toBeVisible();
    expect(screen.getByText("保存在 second。")).toBeVisible();
    act(() => vi.advanceTimersByTime(6000));
    expect(screen.queryByRole("status")).toBeNull();

    snapshot = { ...snapshot, uploads: [...snapshot.uploads] };
    view.rerender(<TransferToasts hidden={false} onOpen={onOpen} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useToasts } from "./feedback";

function Window({ onReady }: { onReady: (toast: ReturnType<typeof useToasts>["toast"]) => void }) {
  const { toast, element } = useToasts();
  onReady(toast);
  return element;
}

describe("a window's toasts", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps a toast whose reasons the member opened until it is closed", () => {
    let toast: ReturnType<typeof useToasts>["toast"] = () => {};
    render(<Window onReady={(value) => (toast = value)} />);
    act(() => {
      toast({ text: "3 个文件没有上传", tone: "error", details: ["a.html：文件是空的", "b.html：文件是空的"] });
      toast({ text: "已上传 2 个页面" });
    });
    fireEvent.click(screen.getByRole("button", { name: "原因" }));
    act(() => vi.advanceTimersByTime(60_000));
    // The other toast went in its time; the one being read is still there.
    expect(screen.queryByText("已上传 2 个页面")).toBeNull();
    expect(screen.getByText("b.html：文件是空的")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText("3 个文件没有上传")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    expect(screen.queryByText("3 个文件没有上传")).toBeNull();
  });

  it("keeps a toast whose reasons are open when newer toasts come", () => {
    let toast: ReturnType<typeof useToasts>["toast"] = () => {};
    render(<Window onReady={(value) => (toast = value)} />);
    act(() => toast({ text: "3 个文件没有上传", tone: "error", details: ["a.html：文件是空的"] }));
    fireEvent.click(screen.getByRole("button", { name: "原因" }));
    act(() => {
      for (const text of ["一", "二", "三", "四"]) toast({ text });
    });
    // The newer ones take each other's places; the one being read keeps its own.
    expect(screen.getByText("a.html：文件是空的")).toBeTruthy();
    expect(screen.queryByText("一")).toBeNull();
    expect(screen.queryByText("二")).toBeNull();
    expect(screen.getByText("三")).toBeTruthy();
    expect(screen.getByText("四")).toBeTruthy();
    // Closed, it frees its place.
    const read = screen.getByText("3 个文件没有上传").parentElement as HTMLElement;
    fireEvent.click(within(read).getByRole("button", { name: "关闭提示" }));
    act(() => toast({ text: "五" }));
    expect(screen.getAllByText(/^[三四五]$/)).toHaveLength(3);
  });

  it("takes a toast away by itself when its reasons stay folded", () => {
    let toast: ReturnType<typeof useToasts>["toast"] = () => {};
    render(<Window onReady={(value) => (toast = value)} />);
    act(() => toast({ text: "2 张未成功", tone: "error", details: ["a.jpg：已不存在"] }));
    act(() => vi.advanceTimersByTime(9_000));
    expect(screen.queryByText("2 张未成功")).toBeNull();
  });
});

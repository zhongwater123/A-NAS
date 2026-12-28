import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const message = "说明载入失败。请先保存其他窗口里的内容，再重新载入页面。";

async function missingRenderer() {
  const load = vi.fn(() => {
    throw new Error("模拟模块异常");
  });
  vi.doMock("./AppMarkdown", load);
  vi.resetModules();
  return { ...(await import("./parts")), load };
}

afterEach(() => {
  vi.doUnmock("./AppMarkdown");
  vi.resetModules();
});

describe("RichText when its renderer fails to load", () => {
  it("shares a failing preload and settles it even without a mounted section", async () => {
    const { preloadMarkdown, load } = await missingRenderer();
    const pending = preloadMarkdown();
    expect(preloadMarkdown()).toBe(pending);
    await expect(pending).resolves.toBeUndefined();
    expect(load).toHaveBeenCalledOnce();
  });

  it("ends loading for every section without displaying the source or retrying on text changes", async () => {
    const { RichText, load } = await missingRenderer();
    const sections = (text: string) => (
      <>
        <RichText text="# 示例标题" />
        <RichText text={text} />
      </>
    );
    const view = render(sections("示例正文"));
    expect(screen.getAllByRole("status", { name: "正在载入说明" })).toHaveLength(2);
    expect(await screen.findAllByText(message)).toHaveLength(2);
    view.rerender(sections("更新正文"));
    expect(screen.queryByRole("status", { name: "正在载入说明" })).toBeNull();
    expect(screen.getAllByText(message)).toHaveLength(2);
    expect(view.container).not.toHaveTextContent(/模拟模块异常|示例标题|示例正文|更新正文/);
    expect(load).toHaveBeenCalledOnce();
  });

  it("shows the same failure on remount after an unmounted section's request fails", async () => {
    const { preloadMarkdown, RichText, load } = await missingRenderer();
    const first = render(<RichText text="先前段落" />);
    const pending = preloadMarkdown();
    first.unmount();
    await pending;
    render(<RichText text="# 新段落" />);
    expect(screen.getByRole("status")).toHaveTextContent(message);
    expect(preloadMarkdown()).toBe(pending);
    expect(load).toHaveBeenCalledOnce();
    expect(screen.queryByText("先前段落")).toBeNull();
  });
});

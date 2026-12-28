import { act, render, screen } from "@testing-library/react";
import { Activity } from "react";
import Markdown from "react-markdown";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Count calls to the real parser, including the configured table and line-break plugins.
vi.mock("react-markdown", async (original) => {
  const module = await original<typeof import("react-markdown")>();
  return { ...module, default: vi.fn(module.default) };
});

beforeEach(() => {
  vi.resetModules();
  vi.mocked(Markdown).mockClear();
});

async function sections() {
  const { preloadMarkdown, RichText } = await import("./parts");
  await preloadMarkdown();
  return (text: string) => (
    <>
      <RichText text="# 示例" />
      <RichText text={text} />
      <RichText text={"| 名称 |\n| --- |\n| 甲 |"} />
    </>
  );
}

describe("RichText", () => {
  it("renders preloaded sections synchronously and skips parsing on a parent rerender", async () => {
    const content = await sections();
    const view = render(content("第一行\n第二行"));
    expect(screen.getByRole("heading", { name: "示例", level: 4 })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "甲" })).toBeInTheDocument();
    expect(view.container.querySelector("p br")).toBeInTheDocument();
    expect(Markdown).toHaveBeenCalledTimes(3);
    view.rerender(content("第一行\n第二行"));
    expect(Markdown).toHaveBeenCalledTimes(3);
  });

  it("parses only the section whose text changed", async () => {
    const content = await sections();
    const view = render(content("旧段落"));
    vi.mocked(Markdown).mockClear();
    view.rerender(content("新段落"));
    expect(screen.getByText("新段落")).toBeInTheDocument();
    expect(screen.queryByText("旧段落")).toBeNull();
    expect(vi.mocked(Markdown).mock.calls.map(([props]) => props.children)).toEqual(["新段落"]);
  });

  it("shows a placeholder until the renderer arrives and uses the latest text", async () => {
    const { RichText } = await import("./parts");
    const view = render(<RichText text="# 未载入" />);
    expect(screen.getByRole("status", { name: "正在载入说明" })).toBeInTheDocument();
    expect(view.container).not.toHaveTextContent("未载入");
    view.rerender(<RichText text="# 更新后" />);
    expect(await screen.findByRole("heading", { name: "更新后" })).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    expect(Markdown).toHaveBeenCalledTimes(1);
  });

  it("picks up a preload that finishes between rendering the placeholder and running effects", async () => {
    const { preloadMarkdown, RichText } = await import("./parts");
    // Activity renders the child while hidden but defers its effects until it is shown.
    const section = <RichText text="# 已就绪" />;
    const view = render(<Activity mode="hidden">{section}</Activity>);
    expect(await screen.findByRole("status", { hidden: true })).toBeInTheDocument();
    await preloadMarkdown();
    await act(async () => view.rerender(<Activity mode="visible">{section}</Activity>));
    expect(screen.getByRole("heading", { name: "已就绪" })).toBeInTheDocument();
  });

  it("shares a pending load across unmount and remount", async () => {
    const { preloadMarkdown, RichText } = await import("./parts");
    const first = render(<RichText text="先前段落" />);
    const pending = preloadMarkdown();
    first.unmount();
    render(<RichText text="当前段落" />);
    expect(preloadMarkdown()).toBe(pending);
    expect(await screen.findByText("当前段落")).toBeInTheDocument();
    expect(vi.mocked(Markdown).mock.calls.map(([props]) => props.children)).toEqual(["当前段落"]);
  });
});

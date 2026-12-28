import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import type { FileEntry } from "../api.generated";
import { FileInspector } from "./FileInspector";
import styles from "./files.module.css";
import type { TextPreview } from "./useTextPreview";

const sample: FileEntry = {
  id: "sample",
  spaceId: "sample",
  name: "示例.txt",
  kind: "file",
  sizeBytes: 0,
  modifiedAt: "2032-01-02T03:04:05Z",
};

function inspector(preview?: Omit<TextPreview, "id">, entry = sample) {
  return (
    <FileInspector
      item={{ ...entry, entry, type: "文本", detail: "" }}
      count={1}
      location="示例"
      viewing={false}
      textPreview={preview && { id: entry.id, ...preview }}
      previewFailed={false}
      onPreviewFailed={vi.fn()}
      onView={vi.fn()}
      onVersions={vi.fn()}
    />
  );
}

it("names the loading status before text is available", () => {
  render(inspector());
  expect(screen.getByRole("status", { name: "正在读取文本预览" })).toHaveClass("loader");
  expect(screen.queryByText("文本内容为空")).not.toBeInTheDocument();
});

it("announces empty text outside the empty, focusable preview", () => {
  render(inspector({ content: "" }));
  const message = screen.getByText("文本内容为空");
  const pre = screen.getByRole("region", { name: "文本预览" }).querySelector("pre")!;
  expect(message).toHaveAttribute("role", "status");
  expect(message).toAppearBefore(pre);
  expect(pre).toBeEmptyDOMElement();
  expect(pre).toHaveAttribute("tabindex", "-1");
});

it("keeps spaces and newlines as text without announcing an empty preview", () => {
  const content = "  \n\t\n";
  render(inspector({ content }));
  expect(screen.getByRole("region", { name: "文本预览" }).querySelector("pre")?.textContent).toBe(content);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("puts the error before cached text and never labels an errored response as empty", () => {
  const error = "暂时无法更新文本预览";
  const { rerender } = render(inspector({ content: "示例内容", error }));
  expect(screen.getByRole("status")).toAppearBefore(screen.getByText("示例内容"));
  expect(screen.queryByRole("button", { name: "重试文本预览" })).not.toBeInTheDocument();
  rerender(inspector({ content: "", error }));
  expect(screen.getByRole("status")).toHaveTextContent(error);
  expect(screen.queryByText("文本内容为空")).not.toBeInTheDocument();
});

it("keeps retry and retrying feedback distinct from the initial loader", () => {
  const retry = vi.fn();
  const { rerender } = render(inspector({ error: "暂时无法读取文本", retry }));
  const button = screen.getByRole("button", { name: "重试文本预览" });
  expect(button).not.toHaveAttribute("aria-disabled", "true");
  rerender(inspector({ error: "正在重试文本预览…", retrying: true }));
  expect(button).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByRole("status")).toHaveTextContent("正在重试文本预览…");
  expect(retry).not.toHaveBeenCalled();
});

const region = () => screen.getByRole("region", { name: "文本预览" });
const scroller = () => region().closest<HTMLElement>(`.${styles.fileInspectorPreview}.${styles.text}`)!;

it.each([
  { id: "second", spaceId: sample.spaceId },
  { id: sample.id, spaceId: "other" },
])("replaces the text scroller on a direct switch to $spaceId/$id", (identity) => {
  const { rerender } = render(inspector({ content: "第一段" }));
  const first = scroller();
  // jsdom stores scrollTop but does not perform layout. Check the owning node.
  first.scrollTop = 80;
  rerender(inspector({ content: "另一段" }, { ...sample, ...identity }));
  expect(scroller()).not.toBe(first);
  expect(scroller().scrollTop).toBe(0);
});

it("keeps the same scroller and focused text when the selection is unchanged", () => {
  const { rerender } = render(inspector({ content: "原文" }));
  const first = scroller();
  screen.getByText("原文").focus();
  first.scrollTop = 80;
  rerender(inspector({ content: "更新后", error: "暂时无法更新文本预览" }, { ...sample, name: "新标题.txt" }));
  expect(scroller()).toBe(first);
  expect(scroller().scrollTop).toBe(80);
  expect(screen.getByText("更新后")).toHaveFocus();
});

it("describes the text region with the selected title", () => {
  const { rerender } = render(inspector({ content: "示例" }));
  expect(region()).toHaveAccessibleDescription("示例.txt");
  rerender(inspector({ content: "示例" }, { ...sample, name: "新标题.txt" }));
  expect(region()).toHaveAccessibleDescription("新标题.txt");
});

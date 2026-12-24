import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";

import { entry } from "../test/handlers/files";
import { FileViewer } from "./FileViewer";

const image = entry("a.png");
const pdf = entry("b.pdf");

function Viewer({ many = true }: { many?: boolean }) {
  const [index, setIndex] = useState(0);
  return (
    <>
      <button type="button">其他窗口</button>
      <FileViewer
        entries={many ? [image, pdf] : [image]}
        index={many ? index : 0}
        onIndex={setIndex}
        onClose={vi.fn()}
        onDownload={vi.fn()}
      />
    </>
  );
}

it("keeps the logical pager focused while crossing image and PDF layouts", async () => {
  render(<Viewer />);
  const user = userEvent.setup();
  const next = within(screen.getByRole("dialog", { name: "预览 a.png" })).getByRole("button", { name: "下一个" });
  next.focus();
  await user.keyboard("{Enter}");
  const pdfViewer = within(screen.getByRole("dialog", { name: "预览 b.pdf" }));
  expect(pdfViewer.getByRole("button", { name: "下一个" })).toHaveFocus();
  const prev = pdfViewer.getByRole("button", { name: "上一个" });
  prev.focus();
  await user.keyboard(" ");
  const imageViewer = within(screen.getByRole("dialog", { name: "预览 a.png" }));
  expect(imageViewer.getByRole("button", { name: "上一个" })).toHaveFocus();
});

it("returns to the dialog only if the focused pager is retired by a refreshed list", () => {
  const view = render(<Viewer />);
  const dialog = screen.getByRole("dialog", { name: "预览 a.png" });
  within(dialog).getByRole("button", { name: "下一个" }).focus();
  view.rerender(<Viewer many={false} />);
  expect(dialog).toHaveFocus();
  view.rerender(<Viewer />);
  expect(dialog).toHaveFocus();
  screen.getByRole("button", { name: "其他窗口" }).focus();
  view.rerender(<Viewer many={false} />);
  expect(screen.getByRole("button", { name: "其他窗口" })).toHaveFocus();
  view.rerender(<Viewer />);
  expect(screen.getByRole("button", { name: "其他窗口" })).toHaveFocus();
});

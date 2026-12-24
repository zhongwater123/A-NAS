import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SharesProvider } from "../shares/SharesProvider";
import { downloads, entry, filesHandlers, sharedSpace } from "../test/handlers/files";
import { sharesHandlers } from "../test/handlers/shares";
import { server } from "../test/server";
import { transferStore } from "../transfers/store";
import { FilePanel } from "./FilePanel";
import { fileVisualURL } from "./preview";

afterEach(() => {
  transferStore.reset();
  localStorage.clear();
  vi.restoreAllMocks();
});

const name = "a.heic";
const v1 = entry(name, { id: "file:preview", sizeBytes: 1024, modifiedAt: "2026-10-14T00:00:00Z" });
const v2 = { ...v1, sizeBytes: 2048, modifiedAt: "2026-10-15T00:00:00Z" };
const other = entry("b.png", { id: "file:other" });
const pdf = entry("c.pdf", { id: "file:pdf" });
const row = (label: RegExp) => screen.findByRole("row", { name: label });

function fixture() {
  const entries = [v1, other, pdf];
  const asked = downloads(entries);
  server.use(...filesHandlers({ spaces: [sharedSpace], entries }), asked.handler, ...sharesHandlers());
  const uid = "user:owner";
  render(
    <SharesProvider userId={uid} active={false} onOpen={() => undefined}>
      <FilePanel
        userID={uid}
        onIntentHandled={() => undefined}
        onOpenTransfers={() => undefined}
        onOpenPhotos={() => undefined}
        onOpenMedia={() => undefined}
        onOpenMusic={() => undefined}
      />
    </SharesProvider>,
  );
  const user = userEvent.setup();
  async function refresh(marker: string, item = entries[0]) {
    entries[0] = item;
    entries[1] = { ...other, name: marker };
    fireEvent.click(screen.getByRole("button", { name: "刷新文件列表" }));
    await row(new RegExp(marker.replace(".", "\\.")));
  }
  return { user, refresh, asked };
}

describe("file image preview version", () => {
  it("keeps an open preview when a same-file rename removes it from the folder search", async () => {
    const { user, refresh } = fixture();
    await row(/a\.heic/);
    await refresh("a.marker.png");
    const query = screen.getByRole("searchbox", { name: "搜索当前目录" });
    await user.type(query, "a.");
    await user.dblClick(await row(/a\.heic/));
    await screen.findByRole("dialog", { name: "预览 a.heic" });
    await refresh("a.updated.png", { ...v1, name: "z.heic" });
    const preview = await screen.findByRole("dialog", { name: "预览 z.heic" });
    expect(query).toHaveValue("a.");
    expect(screen.queryByRole("row", { name: /z\.heic/ })).toBeNull();
    expect(within(preview).queryByRole("button", { name: "下一个" })).toBeNull();
    await user.keyboard("{ArrowRight}");
    expect(preview).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.dblClick(await row(/a\.updated\.png/));
    expect(await screen.findByRole("dialog", { name: "预览 a.updated.png" })).toBeVisible();
  });

  it("closes the preview when a successful folder refresh removes the viewed file", async () => {
    const { user, refresh } = fixture();
    await user.dblClick(await row(/a\.heic/));
    await screen.findByRole("dialog", { name: "预览 a.heic" });
    await refresh("b-replaced.png", { ...v1, id: "file:replacement", name: "replacement.heic" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.dblClick(await row(/replacement\.heic/));
    expect(await screen.findByRole("dialog", { name: "预览 replacement.heic" })).toBeVisible();
  });

  it("recovers the details preview when the same file gets a new HEIF preview URL", async () => {
    const { user, refresh } = fixture();
    await user.click(await row(/a\.heic/));
    const details = within(screen.getByRole("complementary", { name: "详细信息" }));
    const old = details.getByRole("img", { name: name + " 的预览" });
    expect(old).toHaveAttribute("src", fileVisualURL(v1));
    fireEvent.error(old);
    expect(details.queryByRole("img", { name: name + " 的预览" })).toBeNull();
    await refresh("b-unchanged.png");
    expect(details.queryByRole("img", { name: name + " 的预览" })).toBeNull();

    await refresh("b-updated.png", v2);
    const image = details.getByRole("img", { name: name + " 的预览" });
    expect(image).not.toBe(old);
    expect(image).toHaveAttribute("src", fileVisualURL(v2));
    fireEvent.load(image);
    fireEvent.error(old);
    expect(details.getByRole("img", { name: name + " 的预览" })).toBe(image);
    await refresh("b-after.png", { ...v2 });
    expect(details.getByRole("img", { name: name + " 的预览" })).toBe(image);
  });

  it("loads the new preview in the viewer without remounting its focus or accepting detached image events", async () => {
    const { user, refresh, asked } = fixture();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await user.dblClick(await row(/a\.heic/));
    const dialog = await screen.findByRole("dialog", { name: "预览 " + name });
    const preview = within(dialog);
    const old = preview.getByRole("img", { name });
    expect(dialog).toHaveFocus();
    expect(old).toHaveAttribute("src", fileVisualURL(v1));
    fireEvent.error(old);
    expect(preview.getByRole("alert")).toBeVisible();
    await refresh("b-unchanged.png");
    expect(preview.getByRole("alert")).toBeVisible();

    await refresh("b-new.png", v2);
    const image = preview.getByRole("img", { name });
    expect(image).not.toBe(old);
    expect(image).toHaveAttribute("src", fileVisualURL(v2));
    expect(preview.getByRole("status")).toBeVisible();
    fireEvent.load(old);
    fireEvent.error(old);
    expect(preview.getByRole("status")).toBeVisible();
    expect(preview.queryByRole("alert")).toBeNull();
    expect(dialog).toHaveFocus();
    fireEvent.load(image);
    expect(preview.queryByRole("status")).toBeNull();
    await user.click(preview.getByRole("button", { name: "实际大小" }));
    const zoom = preview.getByRole("button", { name: "适合窗口" });
    await refresh("b-after.png", { ...v2 });
    expect(preview.getByRole("img", { name })).toBe(image);
    expect(zoom).toHaveFocus();

    await user.keyboard("{ArrowRight}");
    const next = within(screen.getByRole("dialog", { name: "预览 b-after.png" }));
    expect(next.getByRole("status")).toBeVisible();
    expect(next.getByRole("img", { name: "b-after.png" })).toHaveAttribute("src", fileVisualURL(other));
    expect(next.queryByRole("button", { name: "适合窗口" })).toBeNull();
    await user.click(next.getByRole("button", { name: "下载" }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(asked.sent).toEqual([[other.id]]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();

    await user.dblClick(await row(/c\.pdf/));
    const pdfDialog = screen.getByRole("dialog", { name: "预览 c.pdf" });
    const documentPreview = within(pdfDialog);
    expect(pdfDialog.querySelector("iframe[title='c.pdf']")).toHaveAttribute("src", fileVisualURL(pdf));
    expect(documentPreview.queryByRole("status")).toBeNull();
    await user.click(documentPreview.getByRole("button", { name: "关闭预览" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("ignores events from a still-loading earlier rendition of the same file", async () => {
    const { user, refresh } = fixture();
    await user.dblClick(await row(/a\.heic/));
    const viewer = within(await screen.findByRole("dialog", { name: "预览 " + name }));
    const details = within(screen.getByRole("complementary", { name: "详细信息" }));
    const oldViewer = viewer.getByRole("img", { name });
    const oldDetails = details.getByRole("img", { name: name + " 的预览" });
    await refresh("b-v2.png", v2);
    const currentViewer = viewer.getByRole("img", { name });
    const currentDetails = details.getByRole("img", { name: name + " 的预览" });
    expect(currentViewer).not.toBe(oldViewer);
    expect(currentDetails).not.toBe(oldDetails);
    fireEvent.load(oldViewer);
    fireEvent.error(oldDetails);
    fireEvent.error(oldViewer);
    expect(viewer.getByRole("status")).toBeVisible();
    expect(viewer.queryByRole("alert")).toBeNull();
    expect(details.getByRole("img", { name: name + " 的预览" })).toBe(currentDetails);
    fireEvent.load(currentViewer);
    expect(viewer.queryByRole("status")).toBeNull();
  });
  it("retains focus on the details preview button when a new same-file URL replaces its image", async () => {
    const { user, refresh } = fixture();
    await user.click(await row(/a\.heic/));
    const details = within(screen.getByRole("complementary", { name: "详细信息" }));
    const button = details.getByRole("button", { name: "预览 " + name });
    const old = details.getByRole("img", { name: name + " 的预览" });
    button.focus();
    expect(button).toHaveFocus();
    // Replace the first rendition while it is still cold and loading.
    await refresh("b-focus.png", v2);
    expect(details.getByRole("button", { name: "预览 " + name })).toBe(button);
    expect(button).toHaveFocus();
    const current = details.getByRole("img", { name: name + " 的预览" });
    expect(current).not.toBe(old);
    await refresh("b-focus-same.png", { ...v2 });
    expect(details.getByRole("img", { name: name + " 的预览" })).toBe(current);
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("dialog", { name: "预览 " + name })).toHaveFocus();
  });

  it.each(["{Escape}", "{ArrowRight}"])(
    "keeps the viewer keyboard active after replacing a zoomed rendition (%s)",
    async (key) => {
      const { user, refresh } = fixture();
      await user.dblClick(await row(/a\.heic/));
      const dialog = await screen.findByRole("dialog", { name: "预览 " + name });
      const preview = within(dialog);
      const image = preview.getByRole("img", { name });
      fireEvent.load(image);
      await user.click(preview.getByRole("button", { name: "实际大小" }));
      const zoom = preview.getByRole("button", { name: "适合窗口" });
      expect(zoom).toHaveFocus();
      await refresh("b-v2.png", v2);
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(preview.getByRole("status")).toBeVisible();
      expect(preview.queryByRole("button", { name: "适合窗口" })).toBeNull();
      await user.keyboard(key);
      if (key === "{Escape}") expect(screen.queryByRole("dialog")).toBeNull();
      else expect(screen.getByRole("dialog", { name: "预览 b-v2.png" })).toBeVisible();
    },
  );
  it("does not move focus back from another surface when the loaded image changes", async () => {
    const { user, refresh } = fixture();
    render(<button type="button">另一窗口</button>);
    await user.dblClick(await row(/a\.heic/));
    const preview = within(await screen.findByRole("dialog", { name: "预览 " + name }));
    fireEvent.load(preview.getByRole("img", { name }));
    await user.click(preview.getByRole("button", { name: "实际大小" }));
    expect(preview.getByRole("button", { name: "适合窗口" })).toHaveFocus();
    const outside = screen.getByRole("button", { name: "另一窗口" });
    outside.focus();
    expect(outside).toHaveFocus();
    await refresh("b-external.png", v2);
    expect(preview.getByRole("status")).toBeVisible();
    expect(outside).toHaveFocus();
  });
});

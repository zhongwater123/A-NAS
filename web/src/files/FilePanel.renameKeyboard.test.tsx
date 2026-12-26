import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { SharesProvider } from "../shares/SharesProvider";
import { entry, filesHandlers, fileWrites, ownSpace } from "../test/handlers/files";
import { sharesHandlers } from "../test/handlers/shares";
import { server } from "../test/server";
import { FilePanel } from "./FilePanel";

const name = "notes.txt";

function renderPanels(count: number) {
  const fixture = entry(name, { spaceId: ownSpace.id });
  const writes = fileWrites([fixture]);
  server.use(...filesHandlers({ spaces: [ownSpace], entries: [fixture] }), ...sharesHandlers(), ...writes.handlers);
  const props = {
    userID: "user:fixture",
    onIntentHandled: vi.fn(),
    onOpenTransfers: vi.fn(),
    onOpenPhotos: vi.fn(),
    onOpenMedia: vi.fn(),
    onOpenMusic: vi.fn(),
  };
  render(
    <SharesProvider userId={props.userID} active={false} onOpen={() => undefined}>
      {Array.from({ length: count }, (_, i) => (
        <section key={i} aria-label={`窗口 ${i + 1}`} data-window-id={`fixture-${i}`}>
          <FilePanel {...props} />
        </section>
      ))}
    </SharesProvider>,
  );
  return writes;
}

it("keeps composing Escape in the rename draft, then dismisses on ordinary local Escape", async () => {
  const writes = renderPanels(1);
  const panel = within(screen.getByRole("region", { name: "窗口 1" }));
  const user = userEvent.setup();
  const row = await panel.findByRole("row", { name: new RegExp(name) });
  await user.click(row);
  await user.keyboard("{F2}");
  const input = panel.getByRole("textbox", { name: "新名称" });
  expect(input).toHaveFocus();
  await user.clear(input);
  await user.type(input, "旅行.txt");
  expect(fireEvent.keyDown(input, { key: "Escape", isComposing: true })).toBe(true);
  expect(fireEvent.keyDown(input, { key: "Escape", keyCode: 229 })).toBe(true);
  expect(input).toBeInTheDocument();
  expect(input).toHaveValue("旅行.txt");
  expect(input).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(panel.queryByRole("form", { name: `重命名 ${name}` })).toBeNull();
  const list = panel.getByRole("table", { name: "文件列表" });
  await waitFor(() => expect(list.parentElement).toHaveFocus());
  expect(writes.moves).toEqual([]);
});

it("keeps the draft when another mounted file window receives Escape", async () => {
  const writes = renderPanels(2);
  const first = within(screen.getByRole("region", { name: "窗口 1" }));
  const second = within(screen.getByRole("region", { name: "窗口 2" }));
  const user = userEvent.setup();
  const firstRow = await first.findByRole("row", { name: new RegExp(name) });
  const secondRow = await second.findByRole("row", { name: new RegExp(name) });
  await user.click(firstRow);
  await user.keyboard("{F2}");
  const draft = first.getByRole("textbox", { name: "新名称" });
  await user.clear(draft);
  await user.type(draft, "draft.txt");
  await user.click(secondRow);
  await user.keyboard("{Escape}");
  expect(draft).toBeInTheDocument();
  expect(draft).toHaveValue("draft.txt");
  expect(first.getByRole("form", { name: `重命名 ${name}` })).toBeVisible();
  draft.focus();
  await user.keyboard("{Escape}");
  expect(first.queryByRole("form", { name: `重命名 ${name}` })).toBeNull();
  expect(writes.moves).toEqual([]);
});

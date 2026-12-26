import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import { filesHandlers, ownSpace, sharedSpace } from "../test/handlers/files";
import { trashHandlers, trashItem } from "../test/handlers/trash";
import { server } from "../test/server";
import { fixToday } from "../test/today";
import { TrashPanel } from "./TrashPanel";

fixToday();

it("does not silently reselect a day whose last item disappeared on refresh", async () => {
  const due = (offset: number) => {
    const today = new Date();
    return new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset, 12).toISOString();
  };
  const old = trashItem("Old example.txt", { purgeAt: due(2), sizeBytes: 14 });
  const other = trashItem("Other example.txt", { purgeAt: due(5), sizeBytes: 28 });
  const replacement = trashItem("New example.txt", { purgeAt: old.purgeAt, sizeBytes: old.sizeBytes });
  let items = [old, other];
  const requests = trashHandlers(() => items);
  server.use(...filesHandlers({ spaces: [sharedSpace] }), ...requests.handlers);
  const user = userEvent.setup();
  render(<TrashPanel workspace={false} userId="user:owner" onShowInFiles={() => {}} onOpenWorkspace={() => {}} />);
  const calendar = () => within(screen.getByRole("group", { name: "清理日程" }));
  const bar = () => calendar().getByRole("button", { name: /清理 1 项，共 14 B$/ });
  await screen.findByRole("checkbox", { name: "选择 Old example.txt" });
  const label = bar().getAttribute("aria-label")!;
  await user.click(bar());
  expect(bar()).toHaveAttribute("aria-pressed", "true");
  await waitFor(() => expect(screen.queryByRole("checkbox", { name: "选择 Other example.txt" })).toBeNull());

  const refresh = () => user.click(screen.getByRole("button", { name: "刷新" }));
  // A complete ordinary refresh that retains the day should keep the filter.
  await refresh();
  await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled());
  expect(bar()).toHaveAttribute("aria-pressed", "true");

  items = [other];
  await refresh();
  await screen.findByRole("checkbox", { name: "选择 Other example.txt" });
  expect(calendar().queryByRole("button", { name: label })).toBeNull();
  await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled());

  items = [replacement, other];
  await refresh();
  await screen.findByRole("checkbox", { name: "选择 New example.txt" });
  expect(bar()).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByRole("checkbox", { name: "选择 Other example.txt" })).toBeInTheDocument();
  expect(requests.restores).toEqual([]);
  expect(requests.purged).toEqual([]);
});

it("shows the remaining space when the selected space becomes empty on refresh", async () => {
  const personal = trashItem("Personal example.txt", { spaceId: ownSpace.id });
  const shared = trashItem("Shared example.txt", { spaceId: sharedSpace.id });
  const replacement = trashItem("Replacement example.txt", { spaceId: ownSpace.id });
  let items = [personal, shared];
  const requests = trashHandlers(() => items);
  server.use(...filesHandlers({ spaces: [ownSpace, sharedSpace] }), ...requests.handlers);
  const user = userEvent.setup();
  render(<TrashPanel workspace={false} userId="user:owner" onShowInFiles={() => {}} onOpenWorkspace={() => {}} />);
  await screen.findByRole("checkbox", { name: "选择 Personal example.txt" });
  const tabs = () => within(screen.getByRole("radiogroup", { name: "位置" }));
  await user.click(tabs().getByRole("radio", { name: "个人空间" }));
  await waitFor(() => expect(screen.queryByRole("checkbox", { name: "选择 Shared example.txt" })).toBeNull());

  items = [shared];
  await user.click(screen.getByRole("button", { name: "刷新" }));
  await waitFor(() => expect(screen.queryByRole("radiogroup", { name: "位置" })).toBeNull());
  expect(await screen.findByRole("checkbox", { name: "选择 Shared example.txt" })).toBeInTheDocument();

  items = [replacement, shared];
  await user.click(screen.getByRole("button", { name: "刷新" }));
  await screen.findByRole("checkbox", { name: "选择 Replacement example.txt" });
  expect(tabs().getByRole("radio", { name: "全部" })).toHaveAttribute("aria-checked", "true");
  expect(screen.getByRole("checkbox", { name: "选择 Shared example.txt" })).toBeInTheDocument();
  expect(requests.restores).toEqual([]);
  expect(requests.purged).toEqual([]);
});

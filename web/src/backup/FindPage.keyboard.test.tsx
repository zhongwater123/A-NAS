import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import { backupHandlers, schedule } from "../test/handlers/backup";
import { filesHandlers, ownSpace, sharedSpace } from "../test/handlers/files";
import { http, server } from "../test/server";
import { BackupCenter } from "./BackupCenter";

async function openFind() {
  const spaces = [ownSpace, sharedSpace];
  server.use(
    ...filesHandlers({ spaces }),
    ...backupHandlers({
      schedules: spaces.map((space) => schedule(space)),
    }),
  );
  const user = userEvent.setup();
  render(<BackupCenter userId="user:owner" isAdmin />);
  await user.click(
    within(screen.getByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "找回文件" }),
  );
  const group = await screen.findByRole("radiogroup", { name: "查找范围" });
  return { user, group, input: screen.getByRole("textbox", { name: "在快照中查找" }) };
}

it("changes search range by keyboard and tabs out after the selected range", async () => {
  const { user, group, input } = await openFind();
  const all = within(group).getByRole("radio", { name: "全部空间" });
  const shared = within(group).getByRole("radio", { name: "共享空间" });
  const own = within(group).getByRole("radio", { name: "个人空间" });
  const searched: string[] = [];
  server.use(
    http.get("/api/v1/spaces/{spaceId}/snapshot-search", ({ params, response }) => {
      searched.push(params.spaceId);
      return response(200).json({ items: [], truncated: false });
    }),
  );
  await user.type(input, "sample.txt");
  await waitFor(() => expect(searched.sort()).toEqual([ownSpace.id, sharedSpace.id].sort()));
  searched.length = 0;
  await user.tab({ shift: true });
  expect(all).toHaveFocus();
  await user.keyboard("{End}");
  expect(shared).toHaveFocus();
  expect(shared).toBeChecked();
  await waitFor(() => expect(searched).toEqual([sharedSpace.id]));
  await user.keyboard("{ArrowRight}");
  expect(all).toHaveFocus();
  expect(all).toBeChecked();
  await user.keyboard("{ArrowRight}");
  expect(own).toHaveFocus();
  expect(own).toBeChecked();
  expect(all).toHaveAttribute("tabindex", "-1");
  expect(shared).toHaveAttribute("tabindex", "-1");
  await user.tab();
  expect(input).toHaveFocus();
});

it("returns keyboard focus to the search box when clearing the query", async () => {
  const { user, input } = await openFind();
  await user.type(input, "sample.txt");
  await user.tab();
  expect(screen.getByRole("button", { name: "清除" })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(input).toHaveValue("");
  expect(input).toHaveFocus();
  await user.keyboard("next");
  expect(input).toHaveValue("next");
});

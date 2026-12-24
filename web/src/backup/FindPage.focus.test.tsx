import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import { owner, serve } from "../test/backupCenter";
import { BackupCenter } from "./BackupCenter";

async function enterFindPage() {
  serve();
  const user = userEvent.setup();
  render(<BackupCenter userId={owner} isAdmin />);
  await screen.findByRole("heading", { name: "共享空间还没有开启定时快照" });
  await user.click(
    within(screen.getByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "找回文件" }),
  );
  return user;
}

it("moves between find ranges with radio keys and leaves the group with Tab", async () => {
  const user = await enterFindPage();
  const group = within(screen.getByRole("radiogroup", { name: "查找范围" }));
  const all = group.getByRole("radio", { name: "全部空间" });
  const personal = group.getByRole("radio", { name: "个人空间" });
  const shared = group.getByRole("radio", { name: "共享空间" });
  all.focus();
  await user.keyboard("{ArrowRight}");
  expect(personal).toHaveFocus();
  expect(personal).toHaveAttribute("aria-checked", "true");
  expect(all).toHaveAttribute("tabindex", "-1");
  await user.keyboard("{End}");
  expect(shared).toHaveFocus();
  expect(shared).toHaveAttribute("aria-checked", "true");
  await user.keyboard("{Home}");
  expect(all).toHaveFocus();
  await user.keyboard("{ArrowLeft}");
  expect(shared).toHaveFocus();
  await user.tab();
  expect(screen.getByRole("textbox", { name: "在快照中查找" })).toHaveFocus();
  await user.tab({ shift: true });
  expect(shared).toHaveFocus();
});

it("returns focus to find input after clearing the query", async () => {
  const user = await enterFindPage();
  const input = screen.getByRole("textbox", { name: "在快照中查找" });
  await user.type(input, "example");
  const clear = screen.getByRole("button", { name: "清除" });
  clear.focus();
  await user.keyboard("{Enter}");
  expect(input).toHaveValue("");
  expect(input).toHaveFocus();
});

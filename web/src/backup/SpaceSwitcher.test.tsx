import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import { familyShot, nightly, owner, serve } from "../test/backupCenter";
import { BackupCenter } from "./BackupCenter";

it("moves between snapshot spaces by keyboard and leaves the group with Tab", async () => {
  serve();
  const user = userEvent.setup();
  render(<BackupCenter userId={owner} isAdmin />);
  await screen.findByRole("heading", { name: "共享空间还没有开启定时快照" });
  await user.click(
    within(screen.getByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
  );
  const group = screen.getByRole("radiogroup", { name: "空间" });
  const personal = within(group).getByRole("radio", { name: "个人空间" });
  const shared = within(group).getByRole("radio", { name: "共享空间" });
  await screen.findByRole("region", { name: `快照 ${nightly.name}` });
  personal.focus();
  await user.keyboard("{ArrowRight}");
  expect(shared).toHaveFocus();
  expect(shared).toHaveAttribute("aria-checked", "true");
  expect(await screen.findByRole("region", { name: `快照 ${familyShot.name}` })).toBeVisible();
  await user.tab();
  expect(group.contains(document.activeElement)).toBe(false);
  await user.tab({ shift: true });
  expect(shared).toHaveFocus();
  await user.keyboard("{ArrowRight}");
  expect(personal).toHaveFocus();
  expect(personal).toHaveAttribute("aria-checked", "true");
  expect(await screen.findByRole("region", { name: `快照 ${nightly.name}` })).toBeVisible();
  await user.keyboard("{End}");
  expect(shared).toHaveFocus();
  expect(shared).toHaveAttribute("aria-checked", "true");
  await user.keyboard("{Home}");
  expect(personal).toHaveFocus();
  expect(personal).toHaveAttribute("aria-checked", "true");
  await user.click(shared);
  expect(shared).toHaveFocus();
  expect(shared).toHaveAttribute("aria-checked", "true");
  expect(await screen.findByRole("region", { name: `快照 ${familyShot.name}` })).toBeVisible();
});

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import { folder, hoursAgo, nightly, owner, serve } from "../test/backupCenter";
import type { SnapshotEntry } from "./api";
import { BackupCenter } from "./BackupCenter";

const unchanged: SnapshotEntry = {
  id: "entry:readme",
  snapshotId: nightly.id,
  name: "说明.txt",
  kind: "file",
  sizeBytes: 12,
  modifiedAt: hoursAgo(60),
};

it("browses the snapshot comparison modes with one keyboard tab stop", async () => {
  serve({ snapshotEntries: [{ ...folder, change: "inside" }, unchanged] });
  const user = userEvent.setup();
  render(<BackupCenter userId={owner} isAdmin />);
  await user.click(
    within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
  );
  const browser = within(await screen.findByRole("region", { name: `快照 ${nightly.name}` }));
  await browser.findByText(unchanged.name);
  const group = within(browser.getByRole("radiogroup", { name: "显示" }));
  const all = group.getByRole("radio", { name: "全部" });
  const differences = group.getByRole("radio", { name: /与现在不同/ });
  all.focus();
  await user.keyboard("{ArrowRight}");
  expect(differences).toHaveFocus();
  expect(differences).toHaveAttribute("aria-checked", "true");
  expect(browser.queryByText(unchanged.name)).toBeNull();
  expect(browser.getByText(folder.name)).toBeVisible();
  await user.keyboard("{Home}");
  expect(all).toHaveFocus();
  expect(all).toHaveAttribute("aria-checked", "true");
  expect(browser.getByText(unchanged.name)).toBeVisible();
  await user.tab();
  expect(differences).not.toHaveFocus();
  expect(browser.getByRole("button", { name: "只看这些" })).toHaveFocus();
  await user.tab({ shift: true });
  expect(all).toHaveFocus();
  await user.keyboard("{ArrowLeft}");
  expect(differences).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(all).toHaveFocus();
  await user.keyboard("{End}");
  expect(differences).toHaveFocus();
  await user.click(all);
  expect(all).toHaveFocus();
  expect(browser.getByText(unchanged.name)).toBeVisible();
  await user.click(browser.getByRole("button", { name: "只看这些" }));
  expect(differences).toHaveFocus();
});

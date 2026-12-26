import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";

import { folder, hoursAgo, nightly, owner, personal, serve } from "../test/backupCenter";
import { deferred } from "../test/deferred";
import { http, server } from "../test/server";
import type { SnapshotEntry } from "./api";
import { BackupCenter } from "./BackupCenter";

const changed: SnapshotEntry = { ...folder, change: "inside" };
const unchanged: SnapshotEntry = {
  id: "entry:readme",
  snapshotId: nightly.id,
  name: "说明.txt",
  kind: "file",
  sizeBytes: 12,
  modifiedAt: hoursAgo(60),
};

async function openSnapshots() {
  const user = userEvent.setup();
  render(
    <>
      <button type="button">其他窗口</button>
      <BackupCenter userId={owner} isAdmin />
    </>,
  );
  await user.click(
    within(await screen.findByRole("navigation", { name: "备份中心导航" })).getByRole("button", { name: "快照" }),
  );
  const browser = within(await screen.findByRole("region", { name: `快照 ${nightly.name}` }));
  await browser.findByRole("button", { name: "只看这些" });
  return { user, browser };
}

it.each(["keyboard", "nonfocused"] as const)(
  "keeps focus ownership when activating the diff shortcut (%s)",
  async (input) => {
    serve({ snapshotEntries: [changed, unchanged] });
    const { user, browser } = await openSnapshots();
    const shortcut = browser.getByRole("button", { name: "只看这些" });
    const outside = screen.getByRole("button", { name: "其他窗口" });
    if (input === "keyboard") {
      shortcut.focus();
      expect(shortcut).toHaveFocus();
      await user.keyboard("{Enter}");
    } else {
      outside.focus();
      fireEvent.click(shortcut);
    }
    const differences = browser.getByRole("radio", { name: /与现在不同/ });
    expect(differences).toHaveAttribute("aria-checked", "true");
    expect(browser.queryByRole("button", { name: "只看这些" })).toBeNull();
    expect(browser.queryByText(unchanged.name)).toBeNull();
    expect(input === "keyboard" ? differences : outside).toHaveFocus();
    const all = browser.getByRole("radio", { name: "全部" });
    await user.click(all);
    expect(browser.getByRole("button", { name: "只看这些" })).toBeVisible();
    expect(browser.getByText(unchanged.name)).toBeVisible();
    expect(all).toHaveFocus();
  },
);

it.each(["shortcut", "outside"] as const)(
  "keeps filter selection and focus when a background restore refreshes comparison (%s)",
  async (focus) => {
    const saving = deferred();
    const comparing = deferred();
    let reads = 0;
    let writes = 0;
    serve({ snapshotEntries: [changed, unchanged] });
    server.use(
      http.post("/api/v1/snapshots/{snapshotId}/restore", async ({ request, response }) => {
        writes++;
        const { name } = await request.json();
        await saving.promise;
        return response(201).json({
          id: "file:copy",
          spaceId: personal.id,
          name,
          kind: "directory",
          sizeBytes: 0,
          modifiedAt: hoursAgo(0),
        });
      }),
      http.get("/api/v1/snapshots/{snapshotId}/entries", async ({ response }) => {
        if (++reads === 2) await comparing.promise;
        return response(200).json({ items: [changed, unchanged] });
      }),
    );
    try {
      const { user, browser } = await openSnapshots();
      await user.click(browser.getByRole("button", { name: "全部恢复" }));
      const dialog = within(await screen.findByRole("dialog", { name: "恢复整份快照" }));
      await user.click(dialog.getByRole("button", { name: "恢复" }));
      await user.click(await dialog.findByRole("button", { name: "在后台继续" }));
      const shortcut = browser.getByRole("button", { name: "只看这些" });
      const outside = screen.getByRole("button", { name: "其他窗口" });
      const all = browser.getByRole("radio", { name: "全部" });
      const focused = focus === "shortcut" ? shortcut : outside;
      focused.focus();
      expect(focused).toHaveFocus();
      await act(async () => saving.resolve());
      await waitFor(() => expect(reads).toBe(2));
      expect(browser.queryByRole("button", { name: "只看这些" })).toBeNull();
      expect(all).toHaveAttribute("aria-checked", "true");
      expect(browser.getByText(unchanged.name)).toBeVisible();
      expect(focus === "shortcut" ? all : outside).toHaveFocus();
      await act(async () => comparing.resolve());
      expect(await browser.findByRole("button", { name: "只看这些" })).toBeVisible();
      expect(all).toHaveAttribute("aria-checked", "true");
      expect(focus === "shortcut" ? all : outside).toHaveFocus();
      expect(writes).toBe(1);
      expect(reads).toBe(2);
    } finally {
      saving.resolve();
      comparing.resolve();
    }
  },
);

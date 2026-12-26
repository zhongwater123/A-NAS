import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import App from "./App";
import type { AppShortcut } from "./api.generated";
import { serveDesktop } from "./test/handlers/shell";
import { http, server } from "./test/server";

const first: AppShortcut = {
  id: "jukebox-one",
  title: "Jukebox One",
  webPort: 4533,
  scheme: "http",
  path: "/",
  running: 1,
  total: 1,
};
const second: AppShortcut = { ...first, id: "jukebox-two", title: "Jukebox Two", webPort: 4534 };
const named = (app: AppShortcut) => `打开 ${app.title}（新窗口）`;

async function mountCatalogue(initial: AppShortcut[], query: string) {
  localStorage.clear();
  serveDesktop();
  let items = initial;
  let reads = 0;
  server.use(
    http.get("/api/v1/app-shortcuts", ({ response }) => {
      reads++;
      return response(200).json({ items });
    }),
  );
  const opened = vi.spyOn(window, "open").mockReturnValue(null);
  const user = userEvent.setup();
  const mounted = render(<App />);
  const desktop = await screen.findByRole("region", { name: "桌面应用" });
  await within(desktop).findByRole("button", { name: named(first) });
  const rail = screen.getByRole("complementary", { name: "系统快捷栏" });
  const trigger = within(rail).getByRole("button", { name: "全部应用" });
  await user.click(trigger);
  const launcher = screen.getByRole("dialog", { name: "全部应用" });
  const search = within(launcher).getByRole("searchbox", { name: "搜索应用" });
  await user.type(search, query);
  const refresh = async (next: AppShortcut[]) => {
    items = next;
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  };
  return {
    user,
    mounted,
    launcher,
    trigger,
    search,
    refresh,
    opened,
    reads: () => reads,
  };
}

it("returns focus to the retained search when its focused shortcut disappears and does not take it back", async () => {
  const { user, mounted, launcher, trigger, search, refresh, opened, reads } = await mountCatalogue([first], "Jukebox");
  try {
    await user.keyboard("{ArrowDown}");
    expect(within(launcher).getByRole("button", { name: named(first) })).toHaveFocus();
    await refresh([]);
    await waitFor(() => expect(within(launcher).queryByRole("button", { name: named(first) })).toBeNull());
    expect(within(launcher).getByRole("status")).toHaveTextContent("Jukebox");
    expect(search).toHaveValue("Jukebox");
    expect(reads()).toBe(2);
    expect(search).toHaveFocus();
    await refresh([first]);
    const returning = await within(launcher).findByRole("button", { name: named(first) });
    expect(search).toHaveFocus();
    expect(reads()).toBe(3);
    await user.keyboard("{ArrowDown}");
    expect(returning).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "全部应用" })).toBeNull();
    expect(trigger).toHaveFocus();
    expect(opened).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
    opened.mockRestore();
  }
});

it("lets keyboard navigation continue on a remaining result after the focused shortcut disappears", async () => {
  const { user, mounted, launcher, search, refresh, opened } = await mountCatalogue([first, second], "Jukebox");
  try {
    const next = within(launcher).getByRole("button", { name: named(second) });
    await user.keyboard("{ArrowDown}");
    expect(within(launcher).getByRole("button", { name: named(first) })).toHaveFocus();
    await refresh([second]);
    await waitFor(() => expect(within(launcher).queryByRole("button", { name: named(first) })).toBeNull());
    expect(search).toHaveFocus();
    expect(search).toHaveValue("Jukebox");
    await user.keyboard("{ArrowDown}");
    expect(next).toHaveFocus();
    await refresh([first, second]);
    await within(launcher).findByRole("button", { name: named(first) });
    expect(next).toHaveFocus();
    expect(opened).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
    opened.mockRestore();
  }
});

it("keeps focus on the same matching tile after a catalogue refresh updates its name", async () => {
  const { user, mounted, launcher, refresh, opened } = await mountCatalogue([first, second], "Jukebox");
  try {
    const old = within(launcher).getByRole("button", { name: named(first) });
    await user.keyboard("{ArrowDown}");
    expect(old).toHaveFocus();
    const renamed = { ...first, title: "Jukebox Classic" };
    await refresh([renamed, second]);
    expect(await within(launcher).findByRole("button", { name: named(renamed) })).toBe(old);
    expect(old).toHaveFocus();
    expect(opened).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
    opened.mockRestore();
  }
});

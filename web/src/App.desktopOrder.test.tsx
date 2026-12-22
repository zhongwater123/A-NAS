import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vitest";

import App from "./App";
import type { AppShortcut } from "./api.generated";
import { desktopOrderStorageKey } from "./desktop/useDesktopOrder";
import { deferred } from "./test/deferred";
import { serveDesktop, session } from "./test/handlers/shell";
import { http, server } from "./test/server";

const first: AppShortcut = {
  id: "immich",
  title: "Immich",
  webPort: 2283,
  scheme: "http",
  path: "/",
  running: 4,
  total: 4,
};
const second: AppShortcut = {
  id: "memos",
  title: "Memos",
  webPort: 5230,
  scheme: "http",
  path: "/",
  running: 1,
  total: 1,
};
const desktop = () => screen.getByRole("region", { name: "桌面应用" });
const icons = () => within(desktop());
const order = (root: HTMLElement) =>
  within(root)
    .getAllByRole("button")
    .map((button) => button.textContent!.replace("规划中", ""));
const named = (app: AppShortcut) => `打开 ${app.title}（新窗口）`;

function layout(root: HTMLElement, columns = 3) {
  const slots = () => Array.from(root.querySelectorAll("button"), (button) => button.parentElement!);
  const geometry = (slot: HTMLElement) => {
    const index = slots().indexOf(slot);
    return { left: (index % columns) * 100, top: Math.floor(index / columns) * 100 };
  };
  for (const slot of slots()) {
    Object.defineProperties(slot, {
      offsetLeft: { configurable: true, get: () => geometry(slot).left },
      offsetTop: { configurable: true, get: () => geometry(slot).top },
      offsetWidth: { configurable: true, get: () => 100 },
      offsetHeight: { configurable: true, get: () => 100 },
    });
    slot.getBoundingClientRect = () => {
      const { left, top } = geometry(slot);
      return new DOMRect(left, top, 100, 100);
    };
  }
}

it("restores an actual saved interleaved shortcut after a held cold catalogue read", async () => {
  localStorage.clear();
  serveDesktop({ shortcuts: [first, second] });
  const one = render(<App />);
  await screen.findByRole("region", { name: "桌面应用" });
  const button = await icons().findByRole("button", { name: named(first) });
  button.focus();
  // Use the real keyboard reorder gesture repeatedly until the installed icon
  // sits between two built-in icons.
  for (let i = 0; i < 30 && order(desktop()).indexOf(first.title) > 1; i++) {
    fireEvent.keyDown(button, { altKey: true, key: "ArrowLeft" });
  }
  expect(order(desktop()).slice(0, 3)).toEqual(["文件管理", first.title, "回收站"]);
  const saved = localStorage.getItem(desktopOrderStorageKey)!;
  expect(JSON.parse(saved).slice(0, 3)).toEqual(["files", "app:immich", "trash"]);
  one.unmount();

  const held = deferred();
  let reads = 0;
  serveDesktop();
  server.use(
    http.get("/api/v1/app-shortcuts", async ({ response }) => {
      reads++;
      await held.promise;
      return response(200).json({ items: [first, second] });
    }),
  );
  const two = render(<App />);
  try {
    await screen.findByRole("region", { name: "桌面应用" });
    await waitFor(() => expect(reads).toBe(1));
    expect(icons().queryByRole("button", { name: named(first) })).toBeNull();
    expect(order(desktop()).slice(0, 2)).toEqual(["文件管理", "回收站"]);
    // Open Launcher while the same shortcut read is held.
    fireEvent.click(
      within(screen.getByRole("complementary", { name: "系统快捷栏" })).getByRole("button", { name: "全部应用" }),
    );
    const launcher = within(screen.getByRole("dialog", { name: "全部应用" }));
    expect(launcher.queryByRole("button", { name: named(first) })).toBeNull();
    held.resolve();
    await icons().findByRole("button", { name: named(first) });
    await launcher.findByRole("button", { name: named(first) });
    expect(order(desktop()).slice(0, 3)).toEqual(["文件管理", first.title, "回收站"]);
    const buttons = launcher.getAllByRole("button");
    const a = buttons.indexOf(launcher.getByRole("button", { name: "打开文件管理" }));
    expect
      .soft(buttons.slice(a, a + 3).map((item) => item.getAttribute("aria-label")))
      .toEqual(["打开文件管理", named(first), "打开回收站"]);
    expect(localStorage.getItem(desktopOrderStorageKey)).toBe(saved);
  } finally {
    held.resolve();
    two.unmount();
  }
});

it.each(["Escape", "pointercancel"])(
  "keeps a newly read shortcut visible when a held reorder ends via %s",
  async (cancel) => {
    localStorage.clear();
    serveDesktop({ shortcuts: [first] });
    let items = [first];
    let reads = 0;
    server.use(
      http.get("/api/v1/app-shortcuts", ({ response }) => {
        reads++;
        return response(200).json({ items });
      }),
    );
    const mounted = render(<App />);
    try {
      await screen.findByRole("region", { name: "桌面应用" });
      await icons().findByRole("button", { name: named(first) });
      const original = order(desktop());
      expect(original[0]).toBe("文件管理");
      layout(desktop());
      const settings = icons().getByRole("button", { name: "打开设置" }).parentElement!;
      fireEvent.pointerDown(settings, { button: 0, pointerId: 2, pointerType: "mouse", clientX: 250, clientY: 50 });
      fireEvent.pointerMove(window, { pointerId: 2, clientX: 40, clientY: 50 });
      expect(order(desktop())[0]).toBe("设置");
      items = [first, second];
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      await icons().findByRole("button", { name: named(second) });
      expect(reads).toBe(2);
      if (cancel === "Escape") fireEvent.keyDown(window, { key: "Escape" });
      else fireEvent.pointerCancel(window, { pointerId: 2 });
      expect(order(desktop())).toEqual([...original, second.title]);
      expect(localStorage.getItem(desktopOrderStorageKey)).toBeNull();
      // Another successful identical read does not change the app ID signature.
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      await waitFor(() => expect(reads).toBe(3));
      expect(icons().queryByRole("button", { name: named(second) })).toBeVisible();
      expect(order(desktop())).toEqual([...original, second.title]);
    } finally {
      mounted.unmount();
    }
  },
);

it("never makes persisted unavailable IDs visible for another account", async () => {
  localStorage.clear();
  const saved = JSON.stringify(["store", "app:immich", "files", "trash", "unknown-old"]);
  localStorage.setItem(desktopOrderStorageKey, saved);
  serveDesktop({
    session: { ...session, user: { ...session.user, id: "user:member", username: "member", role: "member" } },
    shortcuts: [second],
  });
  const mounted = render(<App />);
  try {
    await screen.findByRole("region", { name: "桌面应用" });
    await icons().findByRole("button", { name: named(second) });
    expect(icons().queryByRole("button", { name: "打开应用中心" })).toBeNull();
    expect(icons().queryByRole("button", { name: named(first) })).toBeNull();
    expect(order(desktop()).slice(0, 2)).toEqual(["文件管理", "回收站"]);
    expect(localStorage.getItem(desktopOrderStorageKey)).toBe(saved);
  } finally {
    mounted.unmount();
  }
});

it("cannot persist the departed desktop's held drag after an account remount", async () => {
  localStorage.clear();
  serveDesktop();
  const old = render(<App />);
  await screen.findByRole("region", { name: "桌面应用" });
  layout(desktop());
  const store = icons().getByRole("button", { name: "打开应用中心" }).parentElement!;
  fireEvent.pointerDown(store, { button: 0, pointerId: 9, pointerType: "mouse", clientX: 50, clientY: 160 });
  fireEvent.pointerMove(window, { pointerId: 9, clientX: 40, clientY: 50 });
  expect(order(desktop())[0]).toBe("应用中心");
  expect(localStorage.getItem(desktopOrderStorageKey)).toBeNull();
  old.unmount();

  serveDesktop({
    session: { ...session, user: { ...session.user, id: "user:member", username: "member", role: "member" } },
  });
  const fresh = render(<App />);
  try {
    await screen.findByRole("region", { name: "桌面应用" });
    expect(icons().queryByRole("button", { name: "打开应用中心" })).toBeNull();
    fireEvent.keyDown(icons().getByRole("button", { name: "打开回收站" }), { altKey: true, key: "ArrowLeft" });
    expect(order(desktop()).slice(0, 2)).toEqual(["回收站", "文件管理"]);
    const newOrder = localStorage.getItem(desktopOrderStorageKey);
    expect(newOrder).not.toBeNull();
    // Late release is from the retired desktop's still-held gesture.
    fireEvent.pointerUp(window, { pointerId: 9, clientX: 40, clientY: 50 });
    expect(localStorage.getItem(desktopOrderStorageKey)).toBe(newOrder);
    expect(order(desktop()).slice(0, 2)).toEqual(["回收站", "文件管理"]);
  } finally {
    fresh.unmount();
  }
});

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { musicHandlers } from "../test/handlers/music";
import { sizedScrollers } from "../test/layout";
import { server } from "../test/server";
import { MusicPanel } from "./MusicPanel";
import styles from "./music.module.css";
import { track } from "./testTracks";

sizedScrollers();
beforeEach(() => {
  setSession(session({ id: "user:u1", username: "u1", role: "member" }));
  window.localStorage.clear();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  server.use(
    ...musicHandlers({ tracks: [track("file:alpha", { title: "示例甲" }), track("file:beta", { title: "示例乙" })] }),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("returns focus to the sidebar search textbox when its focused clear button vanishes", async () => {
  const user = userEvent.setup();
  render(<MusicPanel userId="user:u1" />);
  await screen.findByText("示例甲");
  const nav = within(screen.getByRole("navigation", { name: "音乐导航" }));
  const input = nav.getByRole("searchbox");
  input.focus();
  await user.type(input, "示例甲");
  await screen.findByRole("heading", { name: "“示例甲”" });
  const clear = nav.getByRole("button", { name: "清除搜索" });
  clear.focus();
  expect(clear).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(input).toHaveValue("");
  expect(input).toHaveFocus();
  await user.keyboard("示例乙");
  expect(await screen.findByRole("heading", { name: "“示例乙”" })).toBeVisible();
});

it("picks recent text search and retains focus on the available inline field in narrow layout", async () => {
  window.localStorage.setItem("a-nas.music.user:u1.searches", '["示例甲"]');
  const { container } = render(<MusicPanel userId="user:u1" />);
  await screen.findByText("示例甲");
  const nav = within(screen.getByRole("navigation", { name: "音乐导航" }));
  const sidebar = nav.getByRole("searchbox");
  sidebar.closest("label")!.style.display = "none";
  vi.spyOn(sidebar, "focus").mockImplementation(() => undefined);
  const narrow = document.createElement("style");
  narrow.textContent = `.${styles.muSearchInline} { display: flex; }`;
  container.append(narrow);
  fireEvent.click(nav.getByLabelText("搜索"));
  const main = within(screen.getByRole("main"));
  const chip = main.getByRole("button", { name: "示例甲" });
  chip.focus();
  await userEvent.setup().keyboard("{Enter}");
  expect(await main.findByRole("heading", { name: "“示例甲”" })).toBeVisible();
  expect(main.getByRole("searchbox", { hidden: true })).toHaveFocus();
});

it("does not move focus or change the active view when an unfocused clear command is invoked", async () => {
  const user = userEvent.setup();
  render(<MusicPanel userId="user:u1" />);
  await screen.findByText("示例甲");
  const nav = within(screen.getByRole("navigation", { name: "音乐导航" }));
  const input = nav.getByRole("searchbox");
  input.focus();
  await user.type(input, "示例甲");
  await screen.findByRole("heading", { name: "“示例甲”" });
  const library = nav.getByRole("button", { name: /^音乐库/ });
  await user.click(library);
  expect(library).toHaveFocus();
  fireEvent.click(nav.getByRole("button", { name: "清除搜索" }));
  expect(library).toHaveFocus();
  expect(library).toHaveAttribute("aria-current", "page");
  expect(input).toHaveValue("");
});

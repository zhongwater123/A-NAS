import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { http, server } from "../test/server";
import { NotificationCenter } from "./NotificationCenter";

vi.mock("../ui/BlockingAlert", () => {
  throw new Error("synthetic alert chunk unavailable");
});
afterEach(() => {
  setSession();
  vi.restoreAllMocks();
});

it("reports unavailable notice code without acknowledging or blocking existing desktop controls", async () => {
  setSession(session());
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const acknowledge = vi.fn();
  const desktop = vi.fn();
  server.use(
    http.get("/api/v1/notifications", ({ response }) =>
      response(200).json({
        items: [
          {
            id: "notification:fixture",
            kind: "credential_reset",
            actorUsername: "fixture",
            createdAt: "2026-12-18T00:00:00Z",
          },
        ],
      }),
    ),
    http.post("/api/v1/notifications/{notificationId}/acknowledge", ({ response }) => {
      acknowledge();
      return response(204).empty();
    }),
  );
  render(
    <>
      <button type="button" onClick={desktop}>
        桌面控件
      </button>
      <NotificationCenter />
    </>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("通知没有被确认");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.getByRole("button", { name: "刷新页面" })).toBeEnabled();
  const outside = screen.getByRole("button", { name: "桌面控件" });
  outside.focus();
  expect(outside).toHaveFocus();
  fireEvent.click(outside);
  expect(desktop).toHaveBeenCalledTimes(1);
  expect(acknowledge).not.toHaveBeenCalled();
  consoleError.mockRestore();
});

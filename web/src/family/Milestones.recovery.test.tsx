import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { familyHandlers, familyRecord } from "../test/handlers/family";
import { http, server } from "../test/server";
import { fixToday } from "../test/today";
import { FamilyPanel } from "./FamilyPanel";

fixToday();

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => undefined;
  Element.prototype.scrollIntoView ??= () => undefined;
  setSession(session({ id: "user:mom", username: "mom", role: "member" }));
});

afterEach(() => {
  setSession();
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "shows the fresh milestone board after an ordinary save succeeds following a failed read (initial success: %s)",
  async (initialSuccess) => {
    let reads = 0;
    let writes = 0;
    const saved = familyRecord({
      kind: "milestone",
      text: "",
      milestone: { title: "练习画画" },
      authorId: "user:mom",
      authorName: "mom",
    });
    server.use(
      ...familyHandlers(),
      http.get("/api/v1/family/babies/{babyId}/milestones", ({ response }) => {
        reads++;
        if (reads === (initialSuccess ? 2 : 1))
          return response(503).json({ error: { code: "unavailable", message: "Temporary read failure" } });
        return response(200).json({
          items:
            reads === 1
              ? []
              : [
                  {
                    title: "练习画画",
                    date: saved.occurredOn,
                    age: { years: 0, months: 7, days: 13, totalMonths: 7 },
                    upcoming: false,
                    record: saved,
                  },
                ],
        });
      }),
      http.post("/api/v1/family/babies/{babyId}/records", ({ response }) => {
        writes++;
        return response(201).json(saved);
      }),
    );
    const user = userEvent.setup();
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await user.click(await screen.findByRole("tab", { name: "大事记" }));
    await waitFor(() => expect(reads).toBe(1));
    await waitFor(() => expect(screen.queryByLabelText("正在读取大事记")).toBeNull());
    expect(screen.queryByRole("heading", { name: "练习画画" })).toBeNull();
    const side = screen.getByRole("complementary");
    const save = async () => {
      await user.click(within(side).getByRole("button", { name: "大事记" }));
      const dialog = await screen.findByRole("dialog");
      await user.type(within(dialog).getByRole("textbox", { name: "发生了什么" }), "练习画画");
      await user.click(within(dialog).getByRole("button", { name: "保存" }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
    };
    if (initialSuccess) {
      await save();
      await waitFor(() => expect(reads).toBe(2));
      await waitFor(() => expect(screen.queryByRole("heading", { name: "大事记" })).toBeNull());
    }
    await save();
    await waitFor(() => expect(writes).toBe(initialSuccess ? 2 : 1));
    await waitFor(() => expect(reads).toBe(initialSuccess ? 3 : 2));
    expect(await screen.findByRole("heading", { name: "练习画画" })).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

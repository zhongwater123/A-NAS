import { act, fireEvent, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { familyHandlers, familyRecord } from "../test/handlers/family";
import { http, server } from "../test/server";
import { FamilyPanel } from "./FamilyPanel";
import styles from "./family.module.css";
import * as format from "./format";

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver ??= class {
    readonly root = null;
    readonly rootMargin = "";
    readonly scrollMargin = "";
    readonly thresholds = [];
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  setSession();
});

it("moves the month ruler without reformatting the mounted journal rows", async () => {
  setSession(session({ id: "user:mom", username: "mom", role: "member" }));
  let viewportMonth = 7;
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.month !== undefined) {
      const bottom = Number(this.dataset.month) > viewportMonth ? 0 : 150;
      return new DOMRect(0, bottom - 100, 100, 100);
    }
    if (this.classList.contains(styles.fcScroll)) return new DOMRect(0, 0, 800, 600);
    return originalRect.call(this);
  });
  const date = vi.spyOn(format, "shortDate");
  const records = Array.from({ length: 120 }, (_, index) => {
    const month = 7 - Math.floor(index / 30);
    return familyRecord({
      id: `journal-${index}`,
      text: `合成日志 ${index}`,
      age: { years: 0, months: month, totalMonths: month, days: 0 },
      authorId: "user:mom",
      authorName: "mom",
    });
  });
  let reads = 0;
  server.use(
    http.get("/api/v1/family/babies/{babyId}/records", ({ request }) => {
      reads++;
      const cursor = new URL(request.url).searchParams.get("cursor");
      const start = cursor ? Number(cursor) : 0;
      return Response.json({
        records: records.slice(start, start + 30),
        next: start + 30 < records.length ? String(start + 30) : undefined,
      });
    }),
    ...familyHandlers(),
  );
  const commits: number[] = [];
  const mounted = render(
    <Profiler id="family" onRender={(_id, _phase, actual) => commits.push(actual)}>
      <FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />
    </Profiler>,
  );
  await screen.findByText("合成日志 29");
  for (let i = 1; i <= 3; i++) {
    fireEvent.click(screen.getByRole("button", { name: "更早的记录" }));
    await screen.findByText(`合成日志 ${i * 30 + 29}`);
  }
  const ruler = screen.getByRole("slider", { name: "按月龄跳转" });
  const scroller = mounted.container.querySelector<HTMLElement>(`.${styles.fcScroll}`)!;
  const rows = Array.from(mounted.container.querySelectorAll("blockquote"));
  expect(rows).toHaveLength(120);
  expect(ruler).toHaveAttribute("aria-valuenow", "7");
  const cold = commits.reduce((total, v) => total + v, 0);
  const samples: number[] = [];
  date.mockClear();
  for (const month of [6, 5, 4, 7, 5, 7]) {
    commits.length = 0;
    viewportMonth = month;
    await act(async () => {
      fireEvent.scroll(scroller);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(ruler).toHaveAttribute("aria-valuenow", String(month));
    samples.push(commits.reduce((total, value) => total + value, 0));
  }
  console.log("timeline120", { cold, samples, dateCalls: date.mock.calls.length });
  expect(Array.from(mounted.container.querySelectorAll("blockquote"))).toEqual(rows);
  expect(reads).toBe(4);
  expect(date).not.toHaveBeenCalled();
}, 20000);

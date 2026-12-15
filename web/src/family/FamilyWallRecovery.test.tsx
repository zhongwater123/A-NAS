import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { familyBaby, familyHandlers, familyOverview } from "../test/handlers/family";
import { apiError, http, server } from "../test/server";
import { FamilyPanel } from "./FamilyPanel";

const earlier = letter("cmt_earlier", "原先已经在墙上的合成留言", "2026-12-02T10:00:00Z");
const sent = letter("cmt_sent", "我的这条合成留言", "2026-12-02T11:00:00Z");
const older = letter("cmt_older", "游标后的更早合成留言", "2026-12-01T09:00:00Z");

function letter(id: string, text: string, createdAt: string) {
  return { id, text, createdAt, authorId: "user:mom", authorName: "mom" };
}

function latch() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function wall() {
  return within(screen.getByRole("heading", { name: "留言墙" }).parentElement!);
}

function letters() {
  return within(wall().getByRole("list"));
}

function orderedNotes() {
  return wall()
    .getAllByRole("listitem")
    .map((row) => row.querySelector("p")?.textContent);
}

function cursorOf(request: Request) {
  return new URL(request.url).searchParams.get("cursor") ?? "";
}

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => undefined;
  Element.prototype.scrollIntoView ??= () => undefined;
});

beforeEach(() => {
  setSession(session({ id: "user:mom", username: "mom", role: "member" }, { csrfToken: "csrf" }));
  server.use(...familyHandlers());
});
afterEach(() => setSession());

async function openWall(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("tab", { name: "家人" }));
}

async function sendWall(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(wall().getByRole("textbox", { name: "留言" }), text);
  await user.click(wall().getByRole("button", { name: "留言" }));
}

describe("Family wall read and send recovery", () => {
  it("reuses the request key after a lost reply only until the draft changes", async () => {
    const keys: string[] = [];
    server.use(
      http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) => response(200).json({ items: [] })),
      http.post("/api/v1/family/babies/{babyId}/wall", async ({ request, response }) => {
        keys.push((await request.json()).requestKey ?? "");
        return keys.length < 3 ? HttpResponse.error() : response(201).json(sent);
      }),
    );
    const user = userEvent.setup();
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await openWall(user);
    const submit = wall().getByRole("button", { name: "留言" });
    await sendWall(user, sent.text);
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() => expect(keys).toHaveLength(2));
    await waitFor(() => expect(submit).toBeEnabled());
    await user.clear(wall().getByRole("textbox", { name: "留言" }));
    await sendWall(user, sent.text);
    await letters().findByText(sent.text);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("does not report an empty wall after removing the only loaded letter with more pages", async () => {
    server.use(
      http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) =>
        response(200).json({ items: [earlier], next: "more" }),
      ),
      http.delete("/api/v1/family/comments/{commentId}", ({ response }) => response(204).empty()),
    );
    const user = userEvent.setup();
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await openWall(user);
    await user.click(await wall().findByRole("button", { name: "留言操作" }));
    await user.click(screen.getByRole("menuitem", { name: "删除留言" }));
    await waitFor(() => expect(wall().queryByText(earlier.text)).toBeNull());
    expect(wall().getByRole("button", { name: "读取更早的留言" })).toBeEnabled();
    expect(wall().queryByText("还没有留言。")).toBeNull();
  });

  it("offers retry after a failed first read and reports empty only on a successful read", async () => {
    const checked = latch();
    const first = latch();
    let reads = 0;
    server.use(
      http.get("/api/v1/family/babies/{babyId}/wall", async ({ response }) => {
        if (++reads === 1) {
          checked.release();
          await first.promise;
          return HttpResponse.error();
        }
        return response(200).json({ items: [] });
      }),
    );
    const user = userEvent.setup();
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    try {
      await openWall(user);
      await checked.promise;
      expect(wall().getByLabelText("正在读取留言")).toBeTruthy();
      expect(wall().queryByText("还没有留言。")).toBeNull();
      await act(async () => first.release());
      expect(await wall().findByRole("alert")).toHaveTextContent("暂时无法读取留言");
      expect(wall().queryByLabelText("正在读取留言")).toBeNull();
      expect(wall().queryByText("还没有留言。")).toBeNull();
      await user.click(wall().getByRole("button", { name: "重试读取留言" }));
      expect(await wall().findByText("还没有留言。")).toBeTruthy();
      expect(wall().queryByRole("alert")).toBeNull();
      expect(reads).toBe(2);
    } finally {
      first.release();
    }
  });

  it("keeps the sent receipt if the replacement read disconnects, then resumes with the supplied cursor", async () => {
    const began = latch();
    const release = latch();
    const answered = latch();
    const cursors: string[] = [];
    const writes: unknown[] = [];
    let originalSignal: AbortSignal | undefined;
    server.use(
      http.get("/api/v1/family/babies/{babyId}/wall", async ({ request, response }) => {
        const cursor = cursorOf(request);
        cursors.push(cursor);
        if (cursor) return cursors.length === 4 ? HttpResponse.error() : response(200).json({ items: [older] });
        if (cursors.length === 1) {
          originalSignal = request.signal;
          began.release();
          await release.promise;
          answered.release();
          return response(200).json({ items: [earlier], next: "unchanged-next" });
        }
        if (cursors.length === 2) return HttpResponse.error();
        return response(200).json({ items: [sent, earlier], next: "actual-next" });
      }),
      http.post("/api/v1/family/babies/{babyId}/wall", async ({ request, response }) => {
        writes.push(await request.json());
        return response(201).json(sent);
      }),
    );
    const user = userEvent.setup();
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    try {
      await openWall(user);
      await began.promise;
      await sendWall(user, sent.text);
      expect(await letters().findByText(sent.text)).toBeTruthy();
      await act(async () => {
        release.release();
        await answered.promise;
      });
      expect(await wall().findByRole("alert")).toHaveTextContent("暂时无法读取留言");
      expect(orderedNotes()).toEqual([sent.text]);
      expect(originalSignal?.aborted).toBe(true);
      expect(cursors).toEqual(["", ""]);
      await user.click(wall().getByRole("button", { name: "重试读取留言" }));
      expect(await wall().findByText(earlier.text)).toBeTruthy();
      expect(orderedNotes()).toEqual([sent.text, earlier.text]);
      await user.click(wall().getByRole("button", { name: "读取更早的留言" }));
      await waitFor(() => expect(cursors).toEqual(["", "", "", "actual-next"]));
      await waitFor(() => expect(wall().getByRole("button", { name: "读取更早的留言" })).toBeEnabled());
      expect(orderedNotes()).toEqual([sent.text, earlier.text]);
      await user.click(wall().getByRole("button", { name: "读取更早的留言" }));
      expect(await wall().findByText(older.text)).toBeTruthy();
      expect(orderedNotes()).toEqual([sent.text, earlier.text, older.text]);
      expect(cursors).toEqual(["", "", "", "actual-next", "actual-next"]);
      expect(writes).toEqual([{ text: sent.text, requestKey: expect.any(String) }]);
    } finally {
      release.release();
    }
  });

  it.each(["然后要发的另一条草稿", sent.text])(
    "preserves the newly typed draft %s during a confirmed send",
    async (draft) => {
      const posted = latch();
      const release = latch();
      let reads = 0;
      const writes: unknown[] = [];
      server.use(
        http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) => {
          reads += 1;
          return response(200).json({ items: [earlier] });
        }),
        http.post("/api/v1/family/babies/{babyId}/wall", async ({ request, response }) => {
          writes.push(await request.json());
          posted.release();
          await release.promise;
          return response(201).json(sent);
        }),
      );
      const user = userEvent.setup();
      render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
      try {
        await openWall(user);
        expect(await wall().findByText(earlier.text)).toBeTruthy();
        await sendWall(user, sent.text);
        await posted.promise;
        const field = wall().getByRole("textbox", { name: "留言" });
        await user.clear(field);
        await user.type(field, draft);
        expect(wall().getByRole("button", { name: "留言" })).toBeDisabled();
        await act(async () => release.release());
        expect(await letters().findByText(sent.text)).toBeTruthy();
        expect(field).toHaveValue(draft);
        expect(orderedNotes()).toEqual([sent.text, earlier.text]);
        expect(reads).toBe(1);
        expect(writes).toEqual([{ text: sent.text, requestKey: expect.any(String) }]);
      } finally {
        release.release();
      }
    },
  );

  it("sends a message once when the button is pressed twice in a row", async () => {
    const answer = latch();
    let writes = 0;
    server.use(
      http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) => response(200).json({ items: [] })),
      http.post("/api/v1/family/babies/{babyId}/wall", async ({ response }) => {
        writes += 1;
        await answer.promise;
        return response(201).json(sent);
      }),
    );
    const user = userEvent.setup();
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await openWall(user);
    await user.type(wall().getByRole("textbox", { name: "留言" }), sent.text);
    const button = wall().getByRole("button", { name: "留言" });
    // Both presses arrive before the button is drawn as disabled.
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    answer.release();
    expect(await letters().findByText(sent.text)).toBeTruthy();
    expect(writes).toBe(1);
  });

  it("does not resurrect a removed letter from a pending first page", async () => {
    const leaveFirst = latch();
    const firstStarted = latch();
    const leaveSecond = latch();
    const secondStarted = latch();
    const staleAnswered = latch();
    let staleSignal: AbortSignal | undefined;
    const deletes: string[] = [];
    let reads = 0;
    server.use(
      http.get("/api/v1/family/babies/{babyId}/wall", async ({ request, response }) => {
        const read = ++reads;
        if (read === 1) {
          firstStarted.release();
          await leaveFirst.promise;
          return response(200).json({ items: [earlier] });
        }
        if (read === 2) {
          staleSignal = request.signal;
          secondStarted.release();
          await leaveSecond.promise;
          staleAnswered.release();
          return response(200).json({ items: [sent, earlier] });
        }
        return response(200).json({ items: [earlier] });
      }),
      http.post("/api/v1/family/babies/{babyId}/wall", ({ response }) => response(201).json(sent)),
      http.delete("/api/v1/family/comments/{commentId}", ({ params, response }) => {
        deletes.push(params.commentId);
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    try {
      await openWall(user);
      await firstStarted.promise;
      await sendWall(user, sent.text);
      const sentRow = (await letters().findByText(sent.text)).closest("li")!;
      await waitFor(() => expect(reads).toBe(2));
      await secondStarted.promise;
      await user.click(within(sentRow).getByRole("button", { name: "留言操作" }));
      await user.click(screen.getByRole("menuitem", { name: "删除留言" }));
      expect(await wall().findByText(earlier.text)).toBeTruthy();
      expect(staleSignal?.aborted).toBe(true);
      await act(async () => {
        leaveSecond.release();
        await staleAnswered.promise;
      });
      expect(orderedNotes()).toEqual([earlier.text]);
      expect({ reads, deletes }).toEqual({ reads: 3, deletes: [sent.id] });
    } finally {
      leaveFirst.release();
      leaveSecond.release();
    }
  });

  it("clears previous letters on read access loss and never restores them after a failed retry", async () => {
    const cursors: string[] = [];
    server.use(
      http.get("/api/v1/family/babies/{babyId}/wall", ({ request, response }) => {
        const cursor = cursorOf(request);
        cursors.push(cursor);
        if (cursor) return response(403).json(apiError("forbidden"));
        if (cursors.length > 1) return HttpResponse.error();
        return response(200).json({ items: [earlier], next: "older" });
      }),
    );
    const user = userEvent.setup();
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    await openWall(user);
    expect(await wall().findByText(earlier.text)).toBeTruthy();
    await user.click(wall().getByRole("button", { name: "读取更早的留言" }));
    expect(await wall().findByRole("alert")).toHaveTextContent("暂时无法读取留言");
    expect(wall().queryByText(earlier.text)).toBeNull();
    expect(wall().queryByRole("button", { name: "读取更早的留言" })).toBeNull();
    await user.click(wall().getByRole("button", { name: "重试读取留言" }));
    expect(await wall().findByRole("alert")).toHaveTextContent("暂时无法读取留言");
    expect(wall().queryByText(earlier.text)).toBeNull();
    await user.type(wall().getByRole("textbox", { name: "留言" }), sent.text);
    expect(wall().getByRole("button", { name: "留言" })).toBeDisabled();
    expect(cursors).toEqual(["", "older", ""]);
  });

  it("keeps two confirmed changes when an explicitly requested older page is still outstanding", async () => {
    const olderStarted = latch();
    const olderReleased = latch();
    const sendStarted = latch();
    const sendReleased = latch();
    const deleteStarted = latch();
    const deleteReleased = latch();
    const newest = letter("cmt_current", "第二条现有合成留言", "2026-12-02T10:30:00Z");
    const cursors: string[] = [];
    const writes: string[] = [];
    server.use(
      http.get("/api/v1/family/babies/{babyId}/wall", async ({ request, response }) => {
        const cursor = cursorOf(request);
        cursors.push(cursor);
        if (!cursor) return response(200).json({ items: [newest, earlier], next: "server-older" });
        olderStarted.release();
        await olderReleased.promise;
        return response(200).json({ items: [older] });
      }),
      http.post("/api/v1/family/babies/{babyId}/wall", async ({ response }) => {
        writes.push("send");
        sendStarted.release();
        await sendReleased.promise;
        return response(201).json(sent);
      }),
      http.delete("/api/v1/family/comments/{commentId}", async ({ params, response }) => {
        writes.push(params.commentId);
        deleteStarted.release();
        await deleteReleased.promise;
        return response(204).empty();
      }),
    );
    const user = userEvent.setup();
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    try {
      await openWall(user);
      const row = (await letters().findByText(earlier.text)).closest("li")!;
      await user.click(wall().getByRole("button", { name: "读取更早的留言" }));
      await olderStarted.promise;
      await sendWall(user, sent.text);
      await sendStarted.promise;
      await user.click(within(row).getByRole("button", { name: "留言操作" }));
      await user.click(screen.getByRole("menuitem", { name: "删除留言" }));
      await deleteStarted.promise;
      await act(async () => {
        sendReleased.release();
        deleteReleased.release();
      });
      await waitFor(() => expect(orderedNotes()).toEqual([sent.text, newest.text]));
      await act(async () => olderReleased.release());
      expect(await letters().findByText(older.text)).toBeTruthy();
      expect(orderedNotes()).toEqual([sent.text, newest.text, older.text]);
      expect(writes).toEqual(["send", earlier.id]);
      expect(cursors[0]).toBe("");
      expect(cursors.slice(1)).toEqual(Array(cursors.length - 1).fill("server-older"));
      expect(cursors.length).toBeLessThanOrEqual(4);
    } finally {
      olderReleased.release();
      sendReleased.release();
      deleteReleased.release();
    }
  });

  it("does not let a late send or an unconfirmed retry uncover a denied wall", async () => {
    const postStarted = latch();
    const postReleased = latch();
    const retryStarted = latch();
    const retryReleased = latch();
    let heads = 0;
    let writes = 0;
    server.use(
      http.get("/api/v1/family/babies/{babyId}/wall", async ({ request, response }) => {
        if (cursorOf(request)) return response(403).json(apiError("forbidden"));
        if (++heads === 1) return response(200).json({ items: [earlier], next: "server-cursor" });
        retryStarted.release();
        await retryReleased.promise;
        return HttpResponse.error();
      }),
      http.post("/api/v1/family/babies/{babyId}/wall", async ({ response }) => {
        writes += 1;
        postStarted.release();
        await postReleased.promise;
        return response(201).json(sent);
      }),
    );
    const user = userEvent.setup();
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    try {
      await openWall(user);
      expect(await letters().findByText(earlier.text)).toBeTruthy();
      await sendWall(user, sent.text);
      await postStarted.promise;
      await user.click(wall().getByRole("button", { name: "读取更早的留言" }));
      expect(await wall().findByRole("alert")).toHaveTextContent("暂时无法读取留言");
      expect(letters().queryByText(earlier.text)).toBeNull();
      await user.click(wall().getByRole("button", { name: "重试读取留言" }));
      await retryStarted.promise;
      await act(async () => postReleased.release());
      await waitFor(() => expect(wall().getByRole("textbox", { name: "留言" })).toHaveValue(""));
      expect(letters().queryByText(sent.text)).toBeNull();
      expect(letters().queryByText(earlier.text)).toBeNull();
      await act(async () => retryReleased.release());
      await waitFor(() => expect(wall().getByRole("button", { name: "重试读取留言" })).toBeEnabled());
      expect(letters().queryByText(sent.text)).toBeNull();
      expect(letters().queryByText(earlier.text)).toBeNull();
      expect({ heads, writes }).toEqual({ heads: 2, writes: 1 });
    } finally {
      postReleased.release();
      retryReleased.release();
    }
  });

  it("cancels a previous baby's read without showing those letters in the next baby's wall", async () => {
    const initial = latch();
    const release = latch();
    const answered = latch();
    const ids: string[] = [];
    let previous: AbortSignal | undefined;
    server.use(
      ...familyHandlers({
        overview: familyOverview({
          babies: [familyBaby(), familyBaby({ id: "baby_2", name: "另一个测试宝宝", nickname: "二号宝宝" })],
        }),
      }),
    );
    server.use(
      http.get("/api/v1/family/babies/{babyId}/wall", async ({ params, request, response }) => {
        ids.push(params.babyId);
        if (params.babyId === "baby_1") {
          previous = request.signal;
          initial.release();
          await release.promise;
          answered.release();
          return response(200).json({ items: [earlier] });
        }
        return response(200).json({ items: [older] });
      }),
    );
    const user = userEvent.setup();
    render(<FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} />);
    try {
      await openWall(user);
      await initial.promise;
      await user.click(
        within(screen.getByRole("navigation", { name: "宝宝" })).getByRole("button", { name: "二号宝宝" }),
      );
      await openWall(user);
      expect(await wall().findByText(older.text)).toBeTruthy();
      expect(previous?.aborted).toBe(true);
      await act(async () => {
        release.release();
        await answered.promise;
      });
      expect(wall().queryByText(earlier.text)).toBeNull();
      expect(ids).toEqual(["baby_1", "baby_2"]);
    } finally {
      release.release();
    }
  });
});

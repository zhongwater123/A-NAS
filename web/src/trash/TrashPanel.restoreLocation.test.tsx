import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import type { FileEntry, RestoredEntry, Session, TrashItem, TrashRestore } from "../api.generated";
import { onRestored } from "../files/changes";
import { deferred } from "../test/deferred";
import { entry, filesHandlers, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { restoredAs, trashHandlers, trashItem } from "../test/handlers/trash";
import { apiError, http, server } from "../test/server";
import { TrashPanel } from "./TrashPanel";

const docs = folder("Docs");
const project = folder("Project", { parentId: docs.id });
const plan = trashItem("Plan.txt", { originalPath: "Docs/Project" });
const receipt = restoredAs(plan, plan.name, { parentId: project.id });
const readError = "无法确认恢复位置，未打开文件管理";
const showLabel = "打开恢复目录";

function serve(items: TrashItem[], receipts: RestoredEntry[], listed: FileEntry[] = []) {
  const locations: [string, string][] = [];
  const versions: string[] = [];
  const { handlers, restores } = trashHandlers(
    () => items,
    (id) => receipts[items.findIndex((item) => item.id === id)],
  );
  server.use(
    ...handlers,
    ...filesHandlers({
      spaces: [ownSpace, sharedSpace],
      entries: listed,
      onList: (spaceId, parentId) => locations.push([spaceId, parentId]),
    }),
    http.get("/api/v1/files/{fileId}/versions", ({ params, response }) => {
      versions.push(params.fileId);
      return response(404).json(apiError("not_found"));
    }),
  );
  return { locations, versions, restores };
}

function versionPath(versions: string[], path: string, kind: RestoredEntry["kind"] = "file") {
  server.use(
    http.get("/api/v1/files/{fileId}/versions", ({ params, response }) => {
      versions.push(params.fileId);
      return response(200).json({ path, name: path.split("/").at(-1)!, kind, inSpace: true, versions: [] });
    }),
  );
}

const panel = (shown: ComponentProps<typeof TrashPanel>["onShowInFiles"], userId = "user:owner") => (
  <TrashPanel workspace={false} userId={userId} onShowInFiles={shown} onOpenWorkspace={vi.fn()} />
);

async function restore(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole("button", { name: "恢复 " + name }));
}

function showFor(name: string) {
  const status = screen.getAllByRole("status").find((element) => element.textContent?.includes(name))!;
  return within(status).getByRole("button", { name: showLabel });
}

afterEach(() => setSession());

it.each([undefined, ""])("opens the confirmed root directly (parentId=%s), not the older names", async (parentId) => {
  const shown = vi.fn();
  const request = serve([plan], [restoredAs(plan, plan.name, { parentId })], [docs, project]);
  const user = userEvent.setup();
  render(panel(shown));
  await restore(user, plan.name);
  expect(await screen.findByText("已恢复“Plan.txt”到 共享空间根目录")).toBeInTheDocument();
  expect(request.locations).toEqual([]);
  await user.click(showFor(plan.name));
  expect(shown).toHaveBeenCalledExactlyOnceWith({ spaceId: sharedSpace.id, spaceKind: "shared", folders: [] });
  expect(request.locations).toEqual([]);
  expect(request.versions).toEqual([]);
  expect(request.restores).toEqual([{ trashId: plan.id, parentId: "", name: plan.name, conflict: "ask" }]);
});

it("resolves a renamed parent at Show time by its same ID without relying on snapshot history", async () => {
  const shown = vi.fn();
  const originalRows = [docs, project, receipt];
  const request = serve([plan], [receipt], originalRows);
  const user = userEvent.setup();
  render(panel(shown));
  await restore(user, plan.name);
  expect(await screen.findByText("已恢复“Plan.txt”到 共享空间")).toBeInTheDocument();
  expect(request.locations).toEqual([]);
  expect(request.versions).toEqual([]);
  originalRows[1] = { ...project, name: "Current" };
  versionPath(request.versions, "Docs/Current/Plan.txt");
  await user.click(showFor(plan.name));
  await waitFor(() =>
    expect(shown).toHaveBeenCalledExactlyOnceWith({
      spaceId: sharedSpace.id,
      spaceKind: "shared",
      folders: [
        { id: docs.id, name: docs.name },
        { id: project.id, name: "Current" },
      ],
    }),
  );
  expect(request.versions).toEqual([receipt.id]);
  expect(request.locations.map(([, id]) => id)).toEqual(["", docs.id, "", docs.id, project.id]);
  expect(request.locations.every(([id]) => id === sharedSpace.id)).toBe(true);
  expect(request.restores).toHaveLength(1);
});

it("does not open a recreated folder of the same name, its ancestor, or another same-named item", async () => {
  const shown = vi.fn();
  const replacement = { ...project, id: "new-project" };
  const request = serve(
    [plan],
    [receipt],
    [docs, replacement, entry(plan.name, { parentId: replacement.id, id: "unrelated-entry" })],
  );
  versionPath(request.versions, "Docs/Project/Plan.txt");
  const user = userEvent.setup();
  render(panel(shown));
  await restore(user, plan.name);
  await user.click(await screen.findByRole("button", { name: showLabel }));
  expect(await screen.findByText(readError)).toBeInTheDocument();
  expect(shown).not.toHaveBeenCalled();
  expect(request.locations.map(([, id]) => id)).toEqual(["", docs.id]);
  expect(request.versions).toEqual([receipt.id]);
  expect(request.restores).toHaveLength(1);
});

it("does not open the old folder when it no longer lists the restored ID at Show time", async () => {
  const shown = vi.fn();
  const request = serve(
    [plan],
    [receipt],
    [docs, project, entry(plan.name, { parentId: project.id, id: "later-file" })],
  );
  const user = userEvent.setup();
  render(panel(shown));
  await restore(user, plan.name);
  await user.click(await screen.findByRole("button", { name: showLabel }));
  expect(await screen.findByText(readError)).toBeInTheDocument();
  expect(shown).not.toHaveBeenCalled();
  expect(request.locations.map(([, id]) => id)).toEqual(["", docs.id, project.id]);
  expect(request.versions).toEqual([]);
  expect(request.restores).toHaveLength(1);
});

it("does not offer to show a receipt whose space differs from the checked trash item", async () => {
  const shown = vi.fn();
  const request = serve([plan], [{ ...receipt, spaceId: ownSpace.id, name: "Other.txt" }], [docs, project, receipt]);
  const user = userEvent.setup();
  render(panel(shown));
  await restore(user, plan.name);
  expect(await screen.findByText("恢复结果未确认，请核对回收站")).toBeInTheDocument();
  expect(screen.queryByText(/Other\.txt/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: showLabel })).toBeNull();
  expect(shown).not.toHaveBeenCalled();
  expect(request.locations).toEqual([]);
  expect(request.versions).toEqual([]);
  expect(request.restores).toHaveLength(1);
});

it("stops at a refused directory read, without walking another destination or replaying restore", async () => {
  const shown = vi.fn();
  const request = serve([plan], [receipt], [docs, project, receipt]);
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", ({ params, query, response }) => {
      request.locations.push([params.spaceId, query.get("parentId") ?? ""]);
      return response(403).json(apiError("forbidden"));
    }),
  );
  const user = userEvent.setup();
  render(panel(shown));
  await restore(user, plan.name);
  await user.click(await screen.findByRole("button", { name: showLabel }));
  expect(await screen.findByText(readError)).toBeInTheDocument();
  expect(shown).not.toHaveBeenCalled();
  expect(request.locations).toEqual([[sharedSpace.id, ""]]);
  expect(request.versions).toEqual([]);
  expect(request.restores).toHaveLength(1);
});

function holdRoot(listed: FileEntry[]) {
  const asked = deferred<AbortSignal>();
  const release = deferred();
  const answered = deferred();
  const reads = vi.fn();
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", async ({ params, query, request, response }) => {
      const parentId = query.get("parentId") ?? "";
      reads(params.spaceId, parentId);
      if (!parentId) {
        asked.resolve(request.signal);
        await release.promise;
        answered.resolve();
      }
      return response(200).json({ items: listed.filter((item) => (item.parentId ?? "") === parentId) });
    }),
  );
  return {
    asked: asked.promise,
    reads,
    release: async () => {
      await act(async () => {
        release.resolve();
        await answered.promise;
      });
    },
  };
}

it("supersedes a pending Show when a newer one opens a different space", async () => {
  const shown = vi.fn();
  const note = trashItem("Note.txt", { spaceId: ownSpace.id });
  const request = serve([plan, note], [receipt, restoredAs(note, note.name)], [docs, project, receipt]);
  const held = holdRoot([docs, project, receipt]);
  const user = userEvent.setup();
  render(panel(shown));
  await restore(user, plan.name);
  await user.click(await screen.findByRole("button", { name: showLabel }));
  const signal = await held.asked;
  try {
    await restore(user, note.name);
    await screen.findByText("已恢复“Note.txt”到 个人空间根目录");
    await user.click(showFor(note.name));
    expect(signal.aborted).toBe(true);
    expect(shown).toHaveBeenCalledExactlyOnceWith({ spaceId: ownSpace.id, spaceKind: "private", folders: [] });
  } finally {
    await held.release();
  }
  expect(shown).toHaveBeenCalledTimes(1);
  expect(held.reads).toHaveBeenCalledExactlyOnceWith(sharedSpace.id, "");
  expect(request.restores).toHaveLength(2);
  expect(request.versions).toEqual([]);
});

it("retires the old account's pending read and toast on A → B → A", async () => {
  const shown = vi.fn();
  const request = serve([plan], [receipt], [docs, project, receipt]);
  const held = holdRoot([docs, project, receipt]);
  const user = userEvent.setup();
  const view = render(panel(shown), { reactStrictMode: true });
  await restore(user, plan.name);
  await user.click(await screen.findByRole("button", { name: showLabel }));
  const signal = await held.asked;
  try {
    view.rerender(panel(shown, "user:other"));
    expect(screen.queryByRole("button", { name: showLabel })).toBeNull();
    view.rerender(panel(shown));
    expect(signal.aborted).toBe(true);
  } finally {
    await held.release();
  }
  expect(shown).not.toHaveBeenCalled();
  expect(screen.queryByText(readError)).toBeNull();
  expect(held.reads).toHaveBeenCalledExactlyOnceWith(sharedSpace.id, "");
  expect(request.restores).toHaveLength(1);
});

const session: Session = {
  csrfToken: "fixture-session-a",
  expiresAt: "2026-10-23T22:00:00Z",
  user: {
    id: "user:owner",
    username: "owner",
    role: "member",
    status: "active",
    createdAt: "2026-10-23T00:00:00Z",
    mustChangePassword: false,
  },
};

it("does not continue the old Show after the session changes before the panel unmounts", async () => {
  setSession(session);
  const shown = vi.fn();
  const request = serve([plan], [receipt], [docs, project, receipt]);
  const held = holdRoot([docs, project, receipt]);
  const user = userEvent.setup();
  render(panel(shown));
  await restore(user, plan.name);
  await user.click(await screen.findByRole("button", { name: showLabel }));
  await held.asked;
  setSession({ ...session, csrfToken: "fixture-session-b" });
  await held.release();
  expect(shown).not.toHaveBeenCalled();
  expect(held.reads).toHaveBeenCalledExactlyOnceWith(sharedSpace.id, "");
  expect(request.versions).toEqual([]);
  expect(request.restores).toHaveLength(1);
});

it.each([
  ["missing name", { ...receipt, name: undefined }],
  ["missing size", { ...receipt, sizeBytes: undefined }],
  ["invalid date", { ...receipt, modifiedAt: "not a date" }],
  ["invalid replacement flag", { ...receipt, replaced: "true" }],
])("does not announce a recovery location for a %s receipt", async (_field, body) => {
  const shown = vi.fn();
  const locations = serve([plan], [receipt]);
  let reads = 0;
  let posts = 0;
  server.use(
    http.get("/api/v1/trash", ({ response }) => {
      reads += 1;
      return response(200).json({ items: posts ? [] : [plan] });
    }),
    http.post("/api/v1/trash/{trashId}/restore", ({ response }) => {
      posts += 1;
      return response.untyped(HttpResponse.json(body));
    }),
  );
  const user = userEvent.setup();
  render(panel(shown));
  await restore(user, plan.name);
  expect(await screen.findByText("恢复结果未确认，请核对回收站")).toBeInTheDocument();
  await screen.findByText("回收站是空的");
  expect(screen.queryByText(/^已恢复/)).toBeNull();
  expect(screen.queryByRole("button", { name: showLabel })).toBeNull();
  expect(shown).not.toHaveBeenCalled();
  expect(locations.locations).toEqual([]);
  expect(locations.versions).toEqual([]);
  expect(reads).toBe(2);
  expect(posts).toBe(1);
});

it("retries an interrupted location read only after the user asks, without another restore", async () => {
  const shown = vi.fn();
  const listed = [docs, project, receipt];
  const request = serve([plan], [receipt], listed);
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", ({ params, query, response }) => {
      const parentId = query.get("parentId") ?? "";
      request.locations.push([params.spaceId, parentId]);
      if (request.locations.length === 1)
        return response.untyped(HttpResponse.json(apiError("unavailable"), { status: 503 }));
      return response(200).json({ items: listed.filter((item) => (item.parentId ?? "") === parentId) });
    }),
  );
  const user = userEvent.setup();
  render(panel(shown));
  await restore(user, plan.name);
  await user.click(await screen.findByRole("button", { name: showLabel }));
  expect(await screen.findByText(readError)).toBeInTheDocument();
  expect(shown).not.toHaveBeenCalled();
  expect(request.locations).toEqual([[sharedSpace.id, ""]]);
  await user.click(screen.getByRole("button", { name: "重新查找位置" }));
  await waitFor(() =>
    expect(shown).toHaveBeenCalledExactlyOnceWith({
      spaceId: sharedSpace.id,
      spaceKind: "shared",
      folders: [
        { id: docs.id, name: docs.name },
        { id: project.id, name: project.name },
      ],
    }),
  );
  expect(request.locations.map(([, id]) => id)).toEqual(["", "", docs.id, project.id]);
  expect(request.versions).toEqual([]);
  expect(request.restores).toHaveLength(1);
});

it("cancels the in-flight Show when the desktop minimizes the recycle bin", async () => {
  const shown = vi.fn();
  const request = serve([plan], [receipt], [docs, project, receipt]);
  const held = holdRoot([docs, project, receipt]);
  const user = userEvent.setup();
  const frame = (hidden: boolean) => (
    <section data-window-id="trash" hidden={hidden}>
      {panel(shown)}
    </section>
  );
  const view = render(frame(false));
  await restore(user, plan.name);
  await user.click(await screen.findByRole("button", { name: showLabel }));
  const signal = await held.asked;
  try {
    view.rerender(frame(true));
    await waitFor(() => expect(signal.aborted).toBe(true));
    view.rerender(frame(false));
  } finally {
    await held.release();
  }
  expect(shown).not.toHaveBeenCalled();
  expect(screen.queryByText(readError)).toBeNull();
  expect(held.reads).toHaveBeenCalledExactlyOnceWith(sharedSpace.id, "");
  expect(request.restores).toHaveLength(1);
});

it.each(["direct", "after conflict"] as const)("does not announce/show a valid-shaped 202 reply (%s)", async (how) => {
  const root = restoredAs(plan, plan.name);
  const shown = vi.fn();
  const announced = vi.fn();
  const observation = serve([plan], [root]);
  const bodies: TrashRestore[] = [];
  server.use(
    http.post("/api/v1/trash/{trashId}/restore", async ({ request, response }) => {
      const body = await request.json();
      bodies.push(body);
      if (how === "after conflict" && body.conflict === "ask") return response(409).json(apiError("name_conflict"));
      return response.untyped(HttpResponse.json(root, { status: 202 }));
    }),
  );
  const stop = onRestored(announced);
  try {
    const user = userEvent.setup();
    render(panel(shown));
    await restore(user, plan.name);
    if (how === "after conflict") {
      const dialog = await screen.findByRole("dialog", { name: "同名项目" });
      await user.click(within(dialog).getByRole("button", { name: /保留两者/ }));
    }
    expect(await screen.findByText("恢复结果未确认，请核对回收站")).toBeInTheDocument();
    expect(screen.queryByText(/^已恢复/)).toBeNull();
    expect(screen.queryByRole("button", { name: showLabel })).toBeNull();
    expect(shown).not.toHaveBeenCalled();
    expect(announced).not.toHaveBeenCalled();
    expect(observation.locations).toEqual([]);
    expect(observation.versions).toEqual([]);
    expect(bodies.map((body) => body.conflict)).toEqual(how === "direct" ? ["ask"] : ["ask", "rename"]);
  } finally {
    stop();
  }
});

it("does not open a previously offered root after an explicit refresh denies the space read", async () => {
  const shown = vi.fn();
  const request = serve([plan], [restoredAs(plan, plan.name)]);
  const user = userEvent.setup();
  render(panel(shown));
  await restore(user, plan.name);
  await screen.findByText("已恢复“Plan.txt”到 共享空间根目录");
  server.use(
    http.get("/api/v1/spaces", ({ response }) =>
      response.untyped(HttpResponse.json(apiError("forbidden"), { status: 403 })),
    ),
  );
  await user.click(screen.getByRole("button", { name: "刷新" }));
  await screen.findByRole("alert");
  await user.click(showFor(plan.name));
  expect(await screen.findByText(readError)).toBeInTheDocument();
  expect(shown).not.toHaveBeenCalled();
  expect(request.locations).toEqual([]);
  expect(request.versions).toEqual([]);
  expect(request.restores).toHaveLength(1);
});

it.each(["closed", "new account visit", "new session"] as const)(
  "keeps confirmed peer refresh separate from a retired Trash window (%s)",
  async (retired) => {
    setSession(session);
    const shown = vi.fn();
    const announced = vi.fn();
    const stop = onRestored(announced);
    const root = restoredAs(plan, plan.name);
    const requested = deferred();
    const release = deferred();
    const sent = deferred();
    let posts = 0;
    serve([plan], [root]);
    server.use(
      http.post("/api/v1/trash/{trashId}/restore", async ({ response }) => {
        posts += 1;
        requested.resolve();
        await release.promise;
        sent.resolve();
        return response(200).json(root);
      }),
    );
    try {
      const user = userEvent.setup();
      const view = render(panel(shown));
      await restore(user, plan.name);
      await requested.promise;
      if (retired === "closed") view.unmount();
      else if (retired === "new account visit") {
        view.rerender(panel(shown, "user:other"));
        view.rerender(panel(shown));
      } else setSession({ ...session, csrfToken: "fixture-session-b" });
      await act(async () => {
        release.resolve();
        await sent.promise;
      });
      if (retired === "closed") await waitFor(() => expect(announced).toHaveBeenCalledExactlyOnceWith(sharedSpace.id));
      else expect(announced).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: showLabel })).toBeNull();
      expect(shown).not.toHaveBeenCalled();
      expect(posts).toBe(1);
    } finally {
      release.resolve();
      stop();
    }
  },
);

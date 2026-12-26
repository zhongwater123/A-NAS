import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";

import { setSession } from "../api/client";
import type { Snapshot, SnapshotMatch, Space } from "../api.generated";
import { deferred } from "../test/deferred";
import { session } from "../test/fixtures";
import { backupHandlers, schedule } from "../test/handlers/backup";
import { filesHandlers } from "../test/handlers/files";
import { http, server } from "../test/server";
import { BackupCenter } from "./BackupCenter";

const owner = "user:find-reader";
const personal: Space = {
  id: "space:find-personal",
  kind: "private",
  name: "find-personal",
  ownerUserId: owner,
  createdAt: "2026-09-01T00:00:00Z",
};
const shared: Space = { id: "space:find-shared", kind: "shared", name: "find-shared", createdAt: personal.createdAt };
const spaces = [personal, shared];
const snapshots: Snapshot[] = spaces.map(({ id: spaceId }) => ({
  id: `snapshot:${spaceId}`,
  spaceId,
  name: "合成快照",
  origin: "scheduled",
  createdBy: owner,
  createdAt: "2026-12-10T00:00:00Z",
  fileCount: 2,
  sizeBytes: 2531,
}));
const searchPath = "/api/v1/spaces/{spaceId}/snapshot-search";
const input = () => screen.getByRole("textbox", { name: "在快照中查找" });
const search = (q: string) => fireEvent.change(input(), { target: { value: q } });
const list = (items: SnapshotMatch[], truncated = false) => Response.json({ items, truncated });

function match(shot: Snapshot, name: string, versions = 1): SnapshotMatch {
  return {
    path: `合成目录/${name}`,
    name,
    kind: "file",
    inSpace: false,
    versions: Array.from({ length: versions }, (_, i) => ({
      snapshotId: shot.id,
      snapshotName: shot.name,
      origin: shot.origin,
      createdAt: shot.createdAt,
      entryId: `entry:${shot.id}:${i}`,
      sizeBytes: 220 + i,
      modifiedAt: `2026-12-0${9 - i}T00:00:00Z`,
      snapshots: 1,
      oldestAt: shot.createdAt,
    })),
  };
}
beforeEach(() => setSession(session({ id: owner, role: "member" }, { csrfToken: "find-test" })));
afterEach(() => setSession());

function serve() {
  // Only ordinary reads are served. Any unexpected write or download fails
  // the repository's shared MSW harness rather than touching a real file.
  server.use(
    ...filesHandlers({ spaces }),
    ...backupHandlers({ snapshots, schedules: spaces.map((space) => schedule(space)) }),
  );
}

class PanelBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <div role="alert">备份窗口渲染失败</div> : this.props.children;
  }
}
it.each(["nested", "partial", "truncated"] as const)(
  "keeps confirmed progressive results when another search space returns %s; retry only that GET",
  async (kind) => {
    serve();
    const good = match(snapshots[0], "个人合同.pdf", 4);
    const other = match(snapshots[1], "共享合同.pdf");
    const held = deferred<Response>();
    const calls: string[] = [];
    let sharedAttempts = 0;
    server.use(
      http.get(searchPath, async ({ params, response }) => {
        calls.push(params.spaceId);
        if (params.spaceId === personal.id) return response(200).json({ items: [good], truncated: false });
        sharedAttempts++;
        if (sharedAttempts === 1) return response.untyped(await held.promise);
        return response(200).json({ items: [other], truncated: false });
      }),
    );
    render(
      <PanelBoundary>
        <section data-window-id="backup">
          <BackupCenter userId={owner} isAdmin={false} />
        </section>
      </PanelBoundary>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "找回文件" }));
    try {
      search("合同");
      const more = await screen.findByRole("button", { name: "显示全部 4 个版本" });
      const row = more.closest("li")!;
      const stable = screen.getByTitle(good.path);
      fireEvent.click(more);
      expect(within(row).getAllByRole("link", { name: "下载这个版本的 个人合同.pdf" })).toHaveLength(4);
      expect(screen.getByText("正在查找…")).toBeVisible();
      const bad =
        kind === "nested"
          ? Response.json({ items: [{ ...other, versions: [null] }], truncated: false })
          : kind === "partial"
            ? Response.json({ items: [other], truncated: false }, { status: 206 })
            : Response.json({ items: [other], truncated: "false" });
      await act(async () => held.resolve(bad));
      // A partial space failure must not turn the whole window into a crash.
      await waitFor(() => expect(screen.getByTitle(good.path)).toBeVisible());
      expect(screen.queryByText("备份窗口渲染失败")).toBeNull();
      expect(await screen.findByText(/共享空间暂时无法查找/)).toBeVisible();
      expect(screen.queryByTitle(other.path)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "重试查找" }));
      expect(await screen.findByTitle(other.path)).toBeVisible();
      expect(screen.getByTitle(good.path)).toBe(stable);
      expect(within(row).getByRole("button", { name: "收起" })).toBeVisible();
      expect(calls).toEqual([personal.id, shared.id, shared.id]);
    } finally {
      held.resolve(list([]));
    }
  },
);

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { FileEntry, FileTransfer, Volume } from "../api.generated";
import { SharesProvider } from "../shares/SharesProvider";
import { entry, filesHandlers, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import { transferStore } from "../transfers/store";
import { FilePanel } from "./FilePanel";

const sources = ["A.bin", "B.bin", "C.bin"].map((name) => entry(name, { spaceId: ownSpace.id }));
const otherFolder = folder("另一个目录");
const spaceButton = (name: RegExp) =>
  within(screen.getByRole("complementary", { name: "目录树" })).getByRole("button", { name });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const fileRow = (name: string) => screen.findByRole("row", { name: new RegExp(name) });

function setup(
  mode: "复制" | "剪切",
  failure: "conflict" | "lost" | "first" | "unread" | "unsent" | "none" = "conflict",
  extra: FileEntry[] = [],
  volumes?: () => Promise<Volume[]>,
) {
  const user = userEvent.setup();
  const conflict = entry(failure === "first" ? "A.bin" : "B.bin", { id: "existing:conflict" });
  const entries = [
    ...sources,
    otherFolder,
    ...(failure === "conflict" || failure === "first" ? [conflict] : []),
    ...extra,
  ];
  const writes: { source: string; target: string; name: string }[] = [];
  let unsent = failure === "unsent";
  // A cross-space move consumes the original ID. A lost reply can follow a real write.
  function write(source: string, body: FileTransfer, move: boolean) {
    const target = body.parentId || "";
    writes.push({ source, target, name: body.name });
    const index = entries.findIndex((item) => item.id === source);
    if (index < 0) return "missing";
    if (unsent && source === sources[1].id) {
      unsent = false; // This request never arrives; the next one does.
      return "lost";
    }
    if (
      entries.some(
        (item) =>
          item.spaceId === body.spaceId &&
          (item.parentId ?? "") === target &&
          item.name.toLowerCase() === body.name.toLowerCase(),
      )
    )
      return "conflict";
    const result = entry(body.name, {
      spaceId: body.spaceId,
      parentId: body.parentId || undefined,
      kind: entries[index].kind,
      id: "placed:" + writes.length,
    });
    entries.push(result);
    if (move) entries.splice(index, 1);
    if (failure === "unread" && source === sources[1].id) {
      server.use(http.get("/api/v1/spaces/{spaceId}/entries", () => HttpResponse.error(), { once: true }));
    }
    return (failure === "lost" || failure === "unread") && source === sources[1].id ? "lost" : result;
  }
  server.use(
    ...filesHandlers({ spaces: [ownSpace, sharedSpace], entries }),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
    http.post("/api/v1/files/{fileId}/copies", async ({ params, request, response }) => {
      const result = write(params.fileId, await request.json(), false);
      if (result === "conflict") return response(409).json(apiError("name_conflict"));
      if (result === "lost") return response.untyped(HttpResponse.error());
      if (result === "missing") return response(404).json(apiError("not_found"));
      return response(201).json(result);
    }),
    http.patch("/api/v1/files/{fileId}", async ({ params, request, response }) => {
      const result = write(params.fileId, await request.json(), true);
      if (result === "conflict") return response(409).json(apiError("name_conflict"));
      if (result === "lost") return response.untyped(HttpResponse.error());
      if (result === "missing") return response(404).json(apiError("not_found"));
      return response(200).json(result);
    }),
  );
  if (volumes)
    server.use(http.get("/api/v1/volumes", async ({ response }) => response(200).json({ items: await volumes() })));
  const noop = () => undefined;
  render(
    <SharesProvider userId="user:owner" active={false} onOpen={noop}>
      <FilePanel
        userID="user:owner"
        onIntentHandled={noop}
        onOpenTransfers={noop}
        onOpenPhotos={noop}
        onOpenMedia={noop}
        onOpenMusic={noop}
      />
    </SharesProvider>,
  );
  async function start() {
    await user.click(await fileRow("A.bin"));
    await user.keyboard("{Control>}a{/Control}");
    await user.click(button(mode));
    if (mode === "剪切") expect(button("粘贴")).toBeDisabled(); // Same-folder move stays a no-op.
    await user.click(spaceButton(/共享空间/));
    await fileRow(otherFolder.name);
    await user.click(button("粘贴"));
  }
  const written = (target = "") => writes.filter((item) => item.target === target).map((item) => item.source);
  // Every name sent, a refused one included.
  const named = () => writes.map((item) => item.name);
  return { user, start, written, named, entries };
}

beforeEach(() => localStorage.clear());
afterEach(() => transferStore.reset());

describe("batch paste", () => {
  it.each(["none", "unread"] as const)(
    "settles a batch while its ancillary capacity read is still pending (%s)",
    async (failure) => {
      let release!: (volumes: Volume[]) => void;
      const delayed = new Promise<Volume[]>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      const initial: Volume = {
        id: "volume:data",
        layout: "single",
        state: "available",
        diskIds: [],
        capacityBytes: 100,
        availableBytes: 70,
      };
      const { user, start, written } = setup("复制", failure, [], async () => {
        reads++;
        return reads === 1 ? [initial] : delayed;
      });
      try {
        await screen.findByRole("progressbar", { name: "数据卷已使用 30%" });
        await start();
        await waitFor(() => expect(reads).toBe(2));
        if (failure === "none") {
          await fileRow("C.bin");
          await waitFor(() => expect(button("粘贴")).toBeEnabled());
          expect(written()).toEqual(sources.map((item) => item.id));
          expect(screen.queryByText(/正在复制/)).not.toBeInTheDocument();
        } else {
          const retry = await screen.findByRole("button", { name: "重试读取目录" });
          expect(button("继续剩余 2 项")).toBeDisabled();
          expect(button("核对后跳过此项")).toBeDisabled();
          await user.click(retry);
          await fileRow("B.bin");
          await waitFor(() => expect(button("继续剩余 2 项")).toBeEnabled());
          expect(written()).toEqual([sources[0].id, sources[1].id]);
        }
        expect(reads).toBe(failure === "none" ? 2 : 3);
        await act(async () => release([{ ...initial, availableBytes: 50 }]));
        expect(await screen.findByRole("progressbar", { name: "数据卷已使用 50%" })).toBeVisible();
      } finally {
        release([]);
      }
    },
  );

  it("requires a fresh listing before resuming a paste after a lost reply", async () => {
    const { user, start, written } = setup("复制", "unread");
    await start();
    const retry = await screen.findByRole("button", { name: "重试读取目录" });
    expect(button("继续剩余 2 项")).toBeDisabled();
    expect(button("核对后跳过此项")).toBeDisabled();
    await user.click(retry);
    await fileRow("B.bin");
    expect(button("继续剩余 2 项")).toBeEnabled();
    expect(written()).toEqual([sources[0].id, sources[1].id]);
  });

  it.each(["复制", "剪切"] as const)(
    "%s: refreshes acknowledged items and resumes only the unconfirmed suffix",
    async (mode) => {
      const { user, start, written } = setup(mode, "unsent");
      await start();
      await waitFor(() => expect(written()).toEqual([sources[0].id, sources[1].id]));
      await fileRow("A.bin");
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("已确认完成 1 项");
      expect(alert).toHaveTextContent("B.bin");
      expect(alert).toHaveTextContent("网络连接中断");
      expect(within(alert).queryByRole("button", { name: "跳过" })).toBeNull();
      expect(button("粘贴")).toBeDisabled();
      await user.click(button("刷新文件列表"));
      await waitFor(() => expect(button("刷新文件列表")).toBeEnabled());
      expect(alert).toHaveTextContent("网络连接中断");
      expect(written()).toEqual([sources[0].id, sources[1].id]);
      await user.click(within(alert).getByRole("button", { name: "继续剩余 2 项" }));
      await fileRow("C.bin");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(written()).toEqual([sources[0].id, sources[1].id, sources[1].id, sources[2].id]);
      if (mode === "剪切") expect(button("粘贴")).toBeDisabled();
    },
  );

  it.each(["复制", "剪切"] as const)("%s: keeps the stopped batch scoped to its target", async (mode) => {
    const { user, start, written } = setup(mode, "unsent");
    await start();
    await screen.findByRole("alert");
    await user.dblClick(await fileRow(otherFolder.name));
    await waitFor(() => expect(button("向上一级")).toBeEnabled());
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(button("粘贴"));
    await fileRow("C.bin");
    const next = mode === "复制" ? sources : sources.slice(1);
    expect(written(otherFolder.id)).toEqual(next.map((item) => item.id));
    await user.click(button("向上一级"));
    await fileRow("A.bin");
    if (mode === "剪切") {
      expect(screen.queryByRole("alert")).toBeNull();
      expect(button("粘贴")).toBeDisabled();
    } else {
      await user.click(button("继续剩余 2 项"));
      await fileRow("C.bin");
      expect(written()).toEqual([sources[0].id, sources[1].id, sources[1].id, sources[2].id]);
    }
  });

  it("replacing the clipboard discards the old continuation, even between two space roots", async () => {
    const { user, start, written } = setup("复制");
    await start();
    await screen.findByRole("alert");
    await user.click(spaceButton(/个人空间/));
    await user.click(await fileRow("C.bin"));
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(button("复制"));
    await user.click(spaceButton(/共享空间/));
    await fileRow(otherFolder.name);
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(button("粘贴"));
    await fileRow("C.bin");
    expect(written()).toEqual(sources.map((item) => item.id));
  });

  it("refreshes after a lost acknowledgement without replaying the entry that may already exist", async () => {
    const { user, start, written } = setup("复制", "lost");
    await start();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("已确认完成 1 项");
    expect(alert).toHaveTextContent("B.bin");
    expect(alert).toHaveTextContent("网络连接中断");
    expect(alert).toHaveTextContent("核对目标目录");
    await fileRow("B.bin"); // The write itself landed before the response was lost.
    expect(screen.queryByRole("row", { name: /C.bin/ })).toBeNull();
    expect(written()).toEqual([sources[0].id, sources[1].id]);
    // Refresh and the normal paste shortcut are not consent to replay an unknown write.
    await user.click(button("刷新文件列表"));
    await user.click(await fileRow("B.bin"));
    await user.keyboard("{Control>}v{/Control}");
    expect(written()).toEqual([sources[0].id, sources[1].id]);
  });

  it("lets the member check and skip a cross-space move whose reply was lost", async () => {
    const { user, start, named } = setup("剪切", "lost");
    await start();
    await fileRow("B.bin");
    await user.click(button("继续剩余 2 项"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("内容已不存在"));
    expect(named()).toEqual(["A.bin", "B.bin", "B.bin"]);
    await waitFor(() => expect(button("核对后跳过此项")).toBeEnabled());
    await user.click(button("核对后跳过此项"));
    await fileRow("C.bin");
    expect(named()).toEqual(["A.bin", "B.bin", "B.bin", "C.bin"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a rejected move to another folder does not clear the original lost-reply stop", async () => {
    const { user, start, written } = setup("剪切", "lost");
    await start();
    expect(await screen.findByRole("alert")).toHaveTextContent("网络连接中断");
    await fileRow("B.bin"); // Cross-space move landed and consumed the source ID.

    await user.dblClick(await fileRow(otherFolder.name));
    await waitFor(() => expect(button("向上一级")).toBeEnabled());
    await user.click(button("粘贴"));
    expect(await screen.findByRole("alert")).toHaveTextContent("内容已不存在");
    expect(written(otherFolder.id)).toEqual([sources[1].id]);

    await waitFor(() => expect(button("向上一级")).toBeEnabled());
    await user.click(button("向上一级"));
    await user.click(await fileRow("B.bin"));
    await user.keyboard("{Control>}v{/Control}");
    const original = await screen.findByRole("alert");
    expect(written()).toEqual([sources[0].id, sources[1].id]);
    expect(original).toHaveTextContent("网络连接中断");
    expect(button("粘贴")).toBeDisabled();
    expect(within(original).getByRole("button", { name: "继续剩余 2 项" })).toBeEnabled();
  });

  it("a confirmed move elsewhere clears only stops for the consumed source", async () => {
    const conflictElsewhere = entry("C.bin", { id: "existing:c", parentId: otherFolder.id });
    const { user, start, written } = setup("剪切", "conflict", [conflictElsewhere]);
    await start();
    expect(await screen.findByRole("alert")).toHaveTextContent("B.bin");
    await user.dblClick(await fileRow(otherFolder.name));
    await fileRow("C.bin");
    await user.click(button("粘贴"));
    expect(await screen.findByRole("alert")).toHaveTextContent("C.bin");
    expect(written(otherFolder.id)).toEqual([sources[1].id, sources[2].id]);

    await waitFor(() => expect(button("向上一级")).toBeEnabled());
    await user.click(button("向上一级"));
    await fileRow("A.bin");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(button("粘贴"));
    await fileRow("C.bin");
    expect(written()).toEqual([sources[0].id, sources[1].id, sources[2].id]);
  });

  it("keeps a first-item rejection visible through a successful list refresh", async () => {
    const { user, start, written } = setup("复制", "first");
    await start();
    const alert = await screen.findByRole("alert");
    await user.click(button("刷新文件列表"));
    await waitFor(() => expect(button("刷新文件列表")).toBeEnabled());
    expect(alert).toHaveTextContent("已粘贴 0 项，还剩 3 项");
    expect(alert).toHaveTextContent("A.bin");
    expect(alert).toHaveTextContent("同名");
    expect(within(alert).getByRole("button", { name: "跳过" })).toBeEnabled();
    expect(within(alert).queryByRole("button", { name: /继续剩余/ })).toBeNull();
    expect(written()).toEqual([sources[0].id]);
  });
});

describe("pasting onto taken names", () => {
  it.each(["复制", "剪切"] as const)("%s: skips the taken name and pastes the rest", async (mode) => {
    const { user, start, written, entries } = setup(mode);
    await start();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("已粘贴 1 项，还剩 2 项。“B.bin”未粘贴：这里已有同名项目");
    await user.click(within(alert).getByRole("button", { name: "跳过" }));
    await fileRow("C.bin");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(written()).toEqual(sources.map((item) => item.id));
    // The skipped original stays where it was, and after a cut it is still the one to paste elsewhere.
    expect(entries).toContain(sources[1]);
    expect(entries.includes(sources[2])).toBe(mode === "复制");
    expect(button("粘贴")).toBeEnabled();
    expect(screen.getByText(mode === "复制" ? /已复制 3 个项目/ : /已剪切“B.bin”/)).toBeInTheDocument();
  });

  it.each(["复制", "剪切"] as const)("%s: keeps both under the first free number, ignoring case", async (mode) => {
    const { user, start, named, entries } = setup(mode, "conflict", [entry("b (1).BIN")]);
    await start();
    await user.click(await screen.findByRole("button", { name: "保留两者" }));
    await fileRow("C.bin");
    await fileRow(String.raw`B \(2\)\.bin`);
    expect(named()).toEqual(["A.bin", "B.bin", "B (2).bin", "C.bin"]);
    expect(entries.includes(sources[1])).toBe(mode === "复制");
    expect(screen.queryByRole("alert")).toBeNull();
    if (mode === "剪切") expect(button("粘贴")).toBeDisabled();
  });

  it("counts on when the list does not know that a number is taken", async () => {
    const { user, start, named, entries } = setup("复制");
    await start();
    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(button("刷新文件列表")).toBeEnabled());
    entries.push(entry("B (1).bin")); // Someone else's, after this list was read.
    await user.click(within(alert).getByRole("button", { name: "保留两者" }));
    await fileRow("C.bin");
    expect(named()).toEqual(["A.bin", "B.bin", "B (1).bin", "B (2).bin", "C.bin"]);
  });

  it.each([
    ["跳过", ["A.bin", "B.bin", "C.bin"]],
    ["保留两者", ["A.bin", "A (1).bin", "B (1).bin", "C (1).bin"]],
  ] as const)("asks once: %s covers the later names too", async (choice, names) => {
    const taken = ["B.bin", "C.bin"].map((name) => entry(name));
    const { user, start, named } = setup("复制", "first", taken);
    await start();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("这一批的同名项目都按你的选择处理");
    await user.click(within(alert).getByRole("button", { name: choice }));
    await waitFor(() => expect(named()).toEqual(names));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("numbers a copy beside its original without asking, however often it is pasted", async () => {
    const { user, named } = setup("复制", "none", [folder("v1.2", { spaceId: ownSpace.id })]);
    await user.click(await fileRow("A.bin"));
    await user.click(button("复制"));
    await user.click(button("粘贴"));
    await fileRow(String.raw`A - 副本\.bin`);
    await user.click(button("粘贴"));
    await fileRow(String.raw`A - 副本 \(2\)\.bin`);
    await user.click(await fileRow(String.raw`v1\.2`));
    await user.click(button("复制"));
    await user.click(button("粘贴"));
    await fileRow(String.raw`v1\.2 - 副本`); // A folder's name has no extension.
    await user.click(button("粘贴"));
    await fileRow(String.raw`v1\.2 - 副本 \(2\)`);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(named()).toEqual(["A - 副本.bin", "A - 副本 (2).bin", "v1.2 - 副本", "v1.2 - 副本 (2)"]);
  });

  it("asks again rather than keep both when an unknown result turns out to have landed", async () => {
    const { user, start, named } = setup("复制", "lost", [entry("A.bin", { id: "existing:a" })]);
    await start();
    await user.click(await screen.findByRole("button", { name: "保留两者" })); // A.bin
    const unknown = await screen.findByRole("button", { name: "继续剩余 2 项" });
    await fileRow("B.bin"); // It landed before the response was lost.
    await user.click(unknown);
    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(alert).toHaveTextContent("“B.bin”的本次请求被拒绝：这里已有同名项目"));
    expect(alert).toHaveTextContent("此前发送的这项结果仍未确认");
    expect(named()).toEqual(["A.bin", "A (1).bin", "B.bin", "B.bin"]);
    await user.click(screen.getByRole("button", { name: "跳过" }));
    await fileRow("C.bin");
    expect(named()).toEqual(["A.bin", "A (1).bin", "B.bin", "B.bin", "C.bin"]);
  });

  it("only offers to skip a folder pasted into itself", async () => {
    const album = folder("照片", { spaceId: ownSpace.id });
    const { user, written } = setup("复制", "none", [album]);
    await user.click(await fileRow("照片"));
    await user.keyboard("{Control>}");
    await user.click(await fileRow("A.bin"));
    await user.keyboard("{/Control}");
    await user.click(button("复制"));
    await user.dblClick(await fileRow("照片"));
    await waitFor(() => expect(button("向上一级")).toBeEnabled());
    await user.click(button("粘贴"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("“照片”未粘贴：文件夹不能放进它自己里面");
    expect(within(alert).queryByRole("button", { name: "保留两者" })).toBeNull();
    await user.click(within(alert).getByRole("button", { name: "跳过" }));
    await fileRow("A.bin");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(written(album.id)).toEqual([sources[0].id]);
  });
});

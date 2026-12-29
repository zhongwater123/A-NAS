import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FileEntry } from "../api.generated";
import { SharesProvider } from "../shares/SharesProvider";
import { deferred } from "../test/deferred";
import { entry, filesHandlers, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { sharesHandlers } from "../test/handlers/shares";
import { trashItem } from "../test/handlers/trash";
import { apiError, http, server } from "../test/server";
import { transferStore } from "../transfers/store";
import { FilePanel } from "./FilePanel";

// What the file manager says of a new folder, a rename and a move to the
// recycle bin that failed. Pasting has its own file.

const [a, b, c] = ["A.bin", "B.bin", "C.bin"].map((name) => entry(name));
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const row = (name: string) => screen.findByRole("row", { name: (label) => label.includes(name) });

const refused = () => HttpResponse.json(apiError("volume_unavailable"), { status: 423 });
const reason = "数据卷当前不可用，请检查存储状态后重试";
const lost = () => HttpResponse.error();
const outcomes = [
  { how: "refused", reply: refused, unreadable: false },
  { how: "unanswered", reply: lost, unreadable: false },
  { how: "unanswered while the folder cannot be read either", reply: lost, unreadable: true },
];

// setup opens the shared space with the entries. The NAS lists what entries
// holds, or nothing while nas.unreadable is set.
function setup(entries: FileEntry[] = [a, b, c]) {
  const nas = { entries, unreadable: false, reads: [] as string[] };
  server.use(
    http.get("/api/v1/spaces/{spaceId}/entries", () => (nas.unreadable ? HttpResponse.error() : undefined)),
    ...filesHandlers({
      spaces: [sharedSpace, ownSpace],
      entries,
      onList: (spaceId, parentId) => nas.reads.push(parentId || spaceId),
    }),
    ...sharesHandlers(),
  );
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
  return { user: userEvent.setup(), nas };
}
type Setup = ReturnType<typeof setup>;

async function rename({ user }: Setup, from: string, to: string) {
  await user.click(await row(from));
  await user.click(button("重命名"));
  const name = screen.getByLabelText("新名称");
  await user.clear(name);
  await user.type(name, `${to}{Enter}`);
}

async function create({ user }: Setup, name: string) {
  await row(a.name);
  await user.click(button("新建"));
  await user.type(screen.getByLabelText("新文件夹名称"), `${name}{Enter}`);
}

async function confirmRemoval({ user }: Setup) {
  await user.click(button("删除"));
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "移到回收站" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
}

async function removeAll(files: Setup) {
  await files.user.click(await row(a.name));
  await files.user.keyboard("{Control>}a{/Control}");
  await confirmRemoval(files);
}

beforeEach(() => localStorage.clear());
afterEach(() => transferStore.reset());

describe.each([
  { what: "a new folder", start: (files: Setup) => create(files, "新名字"), field: "新文件夹名称", submit: "创建" },
  { what: "a rename", start: (files: Setup) => rename(files, a.name, "新名字"), field: "新名称", submit: "保存" },
])("$what", ({ start, field, submit }) => {
  it.each(outcomes)("keeps its form, says why and reads the folder again when $how", async ({ reply, unreadable }) => {
    const files = setup();
    const { user, nas } = files;
    const sent = vi.fn(() => {
      nas.unreadable = unreadable;
      return reply();
    });
    server.use(
      http.untyped.post("/api/v1/spaces/:spaceId/directories", sent),
      http.untyped.patch("/api/v1/files/:fileId", sent),
    );
    await start(files);
    const said =
      reply === refused
        ? reason
        : unreadable
          ? "没有收到 NAS 的答复，列表也没有更新"
          : "没有收到 NAS 的答复，请核对列表";
    expect(await screen.findByText(said)).toBeVisible();
    expect(screen.getByLabelText(field)).toHaveValue("新名字");
    await waitFor(() => expect(button(submit)).toBeEnabled());
    expect(nas.reads).toHaveLength(unreadable ? 1 : 2);

    if (unreadable) {
      nas.unreadable = false;
      nas.entries.push(entry("D.bin"));
      await user.click(button("重新读取"));
      await row("D.bin");
      await waitFor(() => expect(screen.queryByText(said)).toBeNull());
    } else expect(screen.queryByRole("button", { name: "重新读取" })).toBeNull();
    expect(sent).toHaveBeenCalledOnce();
  });
});

it("closes the rename dialog when the name arrived without an answer", async () => {
  const files = setup([a]);
  server.use(
    http.patch("/api/v1/files/{fileId}", async ({ request, response }) => {
      files.nas.entries[0] = { ...a, name: (await request.json()).name };
      return response.untyped(HttpResponse.error());
    }),
  );
  await rename(files, a.name, "新名字.bin");
  expect(await screen.findByText("所选项目已变化，请核对列表后重新选择。")).toBeVisible();
  expect(screen.queryByLabelText("新名称")).toBeNull();
  expect(await row("新名字.bin")).toHaveAttribute("aria-selected", "false");
});

it.each(["the folder, reopened", "another folder", "another space"])(
  "a rename that ends while the member is in %s reads that listing only when it shows the item",
  async (place) => {
    const child = folder("子目录");
    const files = setup([
      a,
      child,
      entry("里面.bin", { parentId: child.id }),
      entry("我的.bin", { spaceId: ownSpace.id }),
    ]);
    const { user, nas } = files;
    const answer = deferred();
    server.use(
      http.patch("/api/v1/files/{fileId}", async ({ request, response }) => {
        const renamed = { ...a, name: (await request.json()).name };
        await answer.promise;
        nas.entries[0] = renamed;
        return response(200).json(renamed);
      }),
    );
    await rename(files, a.name, "新名字.bin");
    if (place === "another folder") {
      await user.dblClick(await row(child.name));
      await row("里面.bin");
    } else {
      await user.click(button(/个人空间 owner/));
      await row("我的.bin");
      if (place !== "another space") {
        await user.click(button(/共享空间 共享/));
        await row(a.name);
      }
    }
    const before = nas.reads.length;
    await act(async () => answer.resolve());
    await waitFor(() => expect(screen.queryByText(/^正在重命名/)).toBeNull());
    if (place === "the folder, reopened") await row("新名字.bin");
    else expect(nas.reads).toHaveLength(before);
    expect(screen.queryByLabelText("新名称")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  },
);

describe("moving to the recycle bin", () => {
  // serveRemovals takes an item off the NAS, or answers with what reply returns for it.
  function serveRemovals({ nas }: Setup, reply: (id: string) => Response | undefined = () => undefined) {
    const sent: string[] = [];
    server.use(
      http.delete("/api/v1/files/{fileId}", ({ params: { fileId }, response }) => {
        sent.push(fileId);
        const answer = reply(fileId);
        if (answer) return response.untyped(answer);
        const at = nas.entries.findIndex((item) => item.id === fileId);
        const [item] = nas.entries.splice(at, 1);
        return response(200).json(trashItem(item.name, { entryId: item.id, spaceId: item.spaceId, kind: item.kind }));
      }),
    );
    return sent;
  }

  it.each(outcomes)("stops, says what became of the batch and selects nothing when $how", async (outcome) => {
    const files = setup();
    const { user, nas } = files;
    let failing = true;
    const sent = serveRemovals(files, (id) => {
      if (id !== b.id || !failing) return;
      failing = false;
      nas.unreadable = outcome.unreadable;
      return outcome.reply();
    });
    await removeAll(files);
    const said = outcome.reply === refused ? `未移到回收站：${reason}` : "移到回收站时没有收到 NAS 的答复，请核对列表";
    const notice = await screen.findByText(`已完成 1 项。“B.bin”${said}。另有 1 项没有处理。`);
    if (outcome.unreadable) {
      nas.unreadable = false;
      await user.click(await screen.findByRole("button", { name: "重试读取目录" }));
    }
    await waitFor(() => expect(screen.queryByRole("row", { name: /A\.bin/ })).toBeNull());
    expect(await row(b.name)).toHaveAttribute("aria-selected", "false");
    expect(sent).toEqual([a.id, b.id]);

    await user.click(await row(c.name));
    await confirmRemoval(files);
    expect(sent).toEqual([a.id, b.id, c.id]);
    expect(notice).not.toBeInTheDocument();
  });

  it("counts an item that is gone already as moved, and goes on", async () => {
    const files = setup();
    const sent = serveRemovals(files, (id) => {
      if (id !== b.id) return;
      files.nas.entries.splice(0, 1);
      return HttpResponse.json(apiError("not_found"), { status: 404 });
    });
    await removeAll(files);
    await waitFor(() => expect(screen.queryByRole("row", { name: /[ABC]\.bin/ })).toBeNull());
    expect(sent).toEqual([a.id, b.id, c.id]);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

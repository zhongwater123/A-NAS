import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { FileEntry } from "../api.generated";
import { deferred } from "../test/deferred";
import { entry, folder, ownSpace, sharedSpace, volume } from "../test/handlers/files";
import { http, server } from "../test/server";
import {
  acceptWrites,
  button,
  type Files,
  lost,
  names,
  openFiles,
  refusal,
  row,
  selected,
  setupFilePanel,
  spaceInTree,
  type Write,
} from "./testFilePanel";

setupFilePanel();

type Mode = "复制" | "剪切";
type Answers = Parameters<typeof acceptWrites>[1];
const modes: Mode[] = ["复制", "剪切"];
const sources = ["A.bin", "B.bin", "C.bin"].map((name) => entry(name, { spaceId: ownSpace.id }));
const [a, b, c] = sources;
const elsewhere = folder("另一个目录");
const taken = entry("B.bin", { id: "file:taken" });
const conflict = "这里已有同名项目（不区分大小写）";

// open shows the personal space, which holds the three files.
function open(extra: FileEntry[] = [], answers?: Answers) {
  const files = openFiles([...sources, elsewhere, ...extra], { spaces: [ownSpace, sharedSpace] });
  const sent = acceptWrites(files, answers);
  return { ...files, sent, sentNames: () => sent.map(({ name }) => name) };
}

// paste copies or cuts the three files and pastes them into the shared space.
async function paste(mode: Mode, extra: FileEntry[] = [], answers?: Answers) {
  const files = open(extra, answers);
  const { user } = files;
  await user.click(await row(a.name));
  await user.keyboard("{Control>}a{/Control}");
  await user.click(button(mode));
  await user.click(spaceInTree("共享空间 共享"));
  await row(elsewhere.name);
  await user.click(button("粘贴"));
  return files;
}

const notice = () => screen.findByRole("alert");
const settled = () => waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
const choose = async ({ user }: Pick<Files, "user">, name: "继续" | "跳过" | "保留两者") => {
  await waitFor(() => expect(button(name)).toBeEnabled());
  await user.click(button(name));
};
// once answers only the first request for the file.
const once = (file: FileEntry, answer: (nas: Files["nas"]) => Response) => {
  let pending = true;
  return ({ id }: Write, nas: Files["nas"]) => {
    if (id !== file.id || !pending) return;
    pending = false;
    return answer(nas);
  };
};

describe.each(modes)("%s and paste", (mode) => {
  const write = mode === "复制" ? "copy" : "move";
  const root = { write, spaceId: sharedSpace.id, parentId: "" };

  it("says that a name is taken, skips it when told to and pastes the rest", async () => {
    const files = await paste(mode, [taken]);
    expect(await notice()).toHaveTextContent(
      `已粘贴 1 项，还剩 2 项。“B.bin”未粘贴：${conflict}。这一批的同名项目都按你的选择处理。`,
    );
    await choose(files, "跳过");
    await row(c.name);
    await settled();
    expect(files.sent).toEqual(sources.map(({ id, name }) => ({ ...root, id, name })));
    // What was skipped is still where it was, and after a cut still the one to paste elsewhere.
    expect(files.nas.entries).toContain(b);
    expect(files.nas.entries.includes(c)).toBe(mode === "复制");
    expect(screen.getByText(mode === "复制" ? /^已复制 3 个项目/ : /^已剪切“B\.bin”/)).toBeVisible();
    expect(screen.queryAllByText(/源内容保留在原空间回收站/)).toHaveLength(mode === "剪切" ? 1 : 0);
    expect(button("粘贴")).toBeEnabled();
  });

  it("keeps both under the first free number, ignoring case and counting on past what the list misses", async () => {
    const files = await paste(mode, [taken, entry("b (1).BIN")]);
    await notice();
    await waitFor(() => expect(button("刷新文件列表")).toBeEnabled());
    files.nas.entries.push(entry("B (2).bin")); // Someone else's, after this list was read.
    await choose(files, "保留两者");
    await row("B (3).bin");
    expect(files.sentNames()).toEqual(["A.bin", "B.bin", "B (2).bin", "B (3).bin", "C.bin"]);
    expect(files.nas.entries.includes(b)).toBe(mode === "复制");
    await settled();
  });

  it("without an answer sends the same item again only when told to, after the folder was read", async () => {
    const files = await paste(mode, [], {
      before: once(b, (nas) => {
        nas.answer = lost;
        return lost();
      }),
    });
    const { user, nas, sent } = files;
    const retry = await screen.findByRole("button", { name: "重试读取目录" });
    expect(
      screen.getByText("已粘贴 1 项，还剩 2 项。“B.bin”粘贴时没有收到 NAS 的答复，请核对目标目录。"),
    ).toBeVisible();
    for (const name of ["继续", "跳过", "粘贴"]) expect(button(name)).toBeDisabled();
    nas.answer = undefined;
    await user.click(retry);
    await row(a.name);
    expect(button("粘贴")).toBeDisabled();
    expect(sent.map(({ id }) => id)).toEqual([a.id, b.id]);
    await choose(files, "继续");
    await row(c.name);
    await settled();
    expect(sent.map(({ id }) => id)).toEqual([a.id, b.id, b.id, c.id]);
  });

  it("keeps a stopped batch to its folder, so that the files can be pasted into another", async () => {
    // The other folder has a C.bin, so the batch stops there too.
    const files = await paste(mode, [entry(c.name, { id: "file:taken", parentId: elsewhere.id })], {
      before: once(b, lost),
    });
    const { user, sent } = files;
    await notice();
    sent.length = 0;
    await user.dblClick(await row(elsewhere.name));
    await waitFor(() => expect(button("粘贴")).toBeEnabled());
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(button("粘贴"));
    await row(b.name);
    expect(await notice()).toHaveTextContent("“C.bin”未粘贴");
    // The first file was moved, so only a copy has it still to paste.
    const left = mode === "复制" ? sources : [b, c];
    expect(sent).toEqual(left.map(({ id, name }) => ({ ...root, id, name, parentId: elsewhere.id })));

    await user.click(button("向上一级"));
    await row(a.name);
    if (mode === "剪切") {
      // B has arrived elsewhere, so nothing is stopped here and C is all that is left.
      expect(screen.queryByRole("alert")).toBeNull();
      await user.click(button("粘贴"));
      await row(c.name);
      expect(screen.queryByText(/^已剪切/)).toBeNull();
    } else {
      sent.length = 0;
      await choose(files, "继续");
      await row(c.name);
      expect(sent.map(({ id }) => id)).toEqual([b.id, c.id]);
    }
  });
});

it("says that a move refused after its copy may have left one, and goes on once the folder was read", async () => {
  const files = await paste("剪切", [], {
    after: once(b, (nas) => {
      nas.entries.push(b);
      nas.answer = lost;
      return refusal(403, "forbidden");
    }),
  });
  const retry = await screen.findByRole("button", { name: "重试读取目录" });
  expect(
    screen.getByText("已粘贴 1 项，还剩 2 项。“B.bin”未粘贴：没有权限执行这项操作；目标目录可能已生成副本。"),
  ).toBeVisible();
  for (const name of ["继续", "跳过"]) expect(button(name)).toBeDisabled();
  files.nas.answer = undefined;
  await files.user.click(retry);
  await choose(files, "跳过");
  await row(c.name);
  await settled();
  expect(files.sentNames()).toEqual(["A.bin", "B.bin", "C.bin"]);
});

it.each([
  { choice: "跳过", sent: ["A.bin", "B.bin", "C.bin"] },
  { choice: "保留两者", sent: ["A.bin", "A (1).bin", "B (1).bin", "C (1).bin"] },
] as const)("asks once about taken names: $choice covers the later ones too", async ({ choice, sent }) => {
  const files = await paste(
    "复制",
    sources.map(({ name }) => entry(name, { id: `taken:${name}` })),
  );
  await notice();
  await choose(files, choice);
  await waitFor(() => expect(files.sentNames()).toEqual(sent));
  await settled();
});

it("copies beside the original under a name of its own, without asking, and shows the space it took", async () => {
  const volumes = [volume({ capacityBytes: 100, availableBytes: 70 })];
  const files = openFiles([a, b], { spaces: [ownSpace], volumes });
  const sent = acceptWrites(files);
  const { user } = files;
  await screen.findByRole("progressbar", { name: "数据卷已使用 30%" });
  await user.click(await row(a.name));
  await user.click(button("复制"));
  volumes[0] = volume({ capacityBytes: 100, availableBytes: 50 });
  // The next paste does not wait until the capacity was read.
  const capacity = deferred();
  server.use(http.get("/api/v1/volumes", async () => void (await capacity.promise)));
  await user.click(button("粘贴"));
  await row("A - 副本.bin");
  expect(selected()).toEqual([]);
  await user.click(button("粘贴"));
  await row("A - 副本 (2).bin");
  capacity.resolve();
  expect(await screen.findByRole("progressbar", { name: "数据卷已使用 50%" })).toBeVisible();
  const beside = { write: "copy", id: a.id, spaceId: ownSpace.id, parentId: "" };
  expect(sent).toEqual([
    { ...beside, name: "A - 副本.bin" },
    { ...beside, name: "A - 副本 (2).bin" },
  ]);
});

it("lets the member skip a move that had arrived although its answer was lost, and that one alone", async () => {
  const files = await paste("剪切", [entry("C.bin", { id: "file:taken" })], { after: once(b, lost) });
  await choose(files, "继续");
  const gone = "内容已不存在，请刷新后重试；目标目录可能已生成副本。";
  await screen.findByText(`已粘贴 1 项，还剩 2 项。“B.bin”未粘贴：${gone}`);
  await choose(files, "跳过");
  await screen.findByText(/“C\.bin”未粘贴：这里已有同名项目/);
  await choose(files, "跳过");
  await settled();
  expect(files.sentNames()).toEqual(["A.bin", "B.bin", "B.bin", "C.bin"]);
});

it("asks again rather than keep both when a copy without an answer had arrived", async () => {
  const files = await paste("复制", [entry("A.bin", { id: "file:taken" })], { after: once(b, lost) });
  await notice();
  await choose(files, "保留两者"); // A.bin
  await choose(files, "继续");
  await screen.findByText(`已粘贴 1 项，还剩 2 项。“B.bin”未粘贴：${conflict}。这一批的同名项目都按你的选择处理。`);
  await choose(files, "跳过");
  await row(c.name);
  expect(files.sentNames()).toEqual(["A.bin", "A (1).bin", "B.bin", "B.bin", "C.bin"]);
});

it("forgets a stopped batch once something else is copied", async () => {
  const files = await paste("复制", [taken]);
  const { user, sent } = files;
  await notice();
  await user.click(spaceInTree("个人空间 owner"));
  await user.click(await row(c.name));
  await user.click(button("复制"));
  await user.click(spaceInTree("共享空间 共享"));
  await row(elsewhere.name);
  expect(screen.queryByRole("alert")).toBeNull();
  sent.length = 0;
  await user.click(button("粘贴"));
  await row(c.name);
  expect(sent.map(({ id }) => id)).toEqual([c.id]);
});

it("only offers to skip a folder pasted into itself", async () => {
  const album = folder("照片", { spaceId: ownSpace.id });
  const files = open([album]);
  const { user, sent } = files;
  await user.click(await row(album.name));
  await user.keyboard("{Control>}");
  await user.click(await row(a.name));
  await user.keyboard("{/Control}");
  await user.click(button("复制"));
  await user.dblClick(await row(album.name));
  await waitFor(() => expect(button("向上一级")).toBeEnabled());
  await user.click(button("粘贴"));
  const stopped = await notice();
  expect(stopped).toHaveTextContent("已粘贴 0 项，还剩 2 项。“照片”未粘贴：文件夹不能放进它自己里面。");
  expect(within(stopped).getAllByRole("button")).toEqual([button("跳过")]);
  await choose(files, "跳过");
  await row(a.name);
  expect(sent).toEqual([{ write: "copy", id: a.id, spaceId: ownSpace.id, parentId: album.id, name: a.name }]);
});

it.each([
  { mode: "复制", where: "back in the folder it went to", shown: ["A - 副本.bin", "A.bin", "Keep.bin"] },
  { mode: "剪切", where: "in the folder it came from", shown: ["Keep.bin"] },
] as const)("$mode and paste leaves alone what was selected since, $where", async (given) => {
  const answer = deferred();
  const files = openFiles([entry("A.bin"), entry("Keep.bin"), folder("别处", { spaceId: ownSpace.id })]);
  const sent = acceptWrites(files, { before: () => answer.promise });
  const { user } = files;
  const goTo = async (space: Parameters<typeof spaceInTree>[0], name: string) => {
    await user.click(spaceInTree(space));
    await row(name);
  };
  await user.click(await row("A.bin"));
  await user.click(button(given.mode));
  if (given.mode === "剪切") await goTo("个人空间 owner", "别处");
  await user.click(button("粘贴"));
  await waitFor(() => expect(sent).toHaveLength(1));
  if (given.mode === "复制") await goTo("个人空间 owner", "别处");
  await goTo("共享空间 共享", "Keep.bin");
  await user.click(await row("Keep.bin"));
  await act(async () => answer.resolve());
  await waitFor(() => expect(names()).toEqual(given.shown));
  expect(selected()).toEqual(["Keep.bin"]);
});

it("pastes the whole batch once, although the window was closed", async () => {
  const answer = deferred();
  const files = await paste("剪切", [], { before: () => answer.promise });
  await waitFor(() => expect(files.sent).toHaveLength(1));
  expect(button("粘贴")).toBeDisabled();
  files.unmount();
  answer.resolve();
  await waitFor(() => expect(files.sentNames()).toEqual(["A.bin", "B.bin", "C.bin"]));
});

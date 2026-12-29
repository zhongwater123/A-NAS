import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SharesProvider } from "../shares/SharesProvider";
import { entry, type FilesOptions, filesHandlers, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import { transferStore } from "../transfers/store";
import { FilePanel } from "./FilePanel";
import type { FileLocationIntent } from "./model";

const family = folder("家庭", { id: "folder:family", spaceId: sharedSpace.id });
const medical = folder("医疗", {
  id: "folder:medical",
  spaceId: sharedSpace.id,
  parentId: family.id,
});
const report = entry("2024体检报告.pdf", {
  id: "file:report",
  spaceId: sharedSpace.id,
  parentId: medical.id,
});
const notes = entry("笔记.txt", { id: "file:notes", spaceId: ownSpace.id });

// serve answers the file manager's reads, and the share provider's, which
// polls around every window: nothing is shared here.
function serve(options: FilesOptions) {
  server.use(
    ...filesHandlers(options),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
  );
}

function renderFiles(intent?: FileLocationIntent) {
  render(
    <SharesProvider userId="user:owner" active={false} onOpen={() => undefined}>
      <FilePanel
        userID="user:owner"
        intent={intent}
        onIntentHandled={vi.fn()}
        onOpenTransfers={vi.fn()}
        onOpenPhotos={vi.fn()}
        onOpenMedia={vi.fn()}
        onOpenMusic={vi.fn()}
      />
    </SharesProvider>,
  );
}

beforeEach(() => localStorage.clear());
afterEach(() => transferStore.reset());

describe("searching all spaces", () => {
  it("finds a name in another space and opens the folder that holds it", async () => {
    const searched: string[] = [];
    serve({
      spaces: [ownSpace, sharedSpace],
      entries: [notes, family, medical, report],
      found: (q) => {
        searched.push(q);
        return q === "体检"
          ? [
              {
                ...report,
                folders: [
                  { id: family.id, name: family.name },
                  { id: medical.id, name: medical.name },
                ],
              },
            ]
          : [];
      },
    });
    const user = userEvent.setup();
    renderFiles();
    await screen.findByRole("row", { name: /笔记\.txt/ });

    // The box filters the open folder until it is told to search all spaces.
    const scope = screen.getByRole("button", { name: "所有空间" });
    expect(scope.getAttribute("aria-pressed")).toBe("false");
    await user.click(scope);
    expect(scope.getAttribute("aria-pressed")).toBe("true");
    await user.type(screen.getByLabelText("搜索所有空间"), "体检");

    const results = await screen.findByRole("list", { name: "搜索结果" });
    const match = within(results).getByRole("button", {
      name: /2024体检报告\.pdf/,
    });
    expect(match.textContent).toContain("共享空间 / 家庭 / 医疗");
    expect(within(match).getByText("体检").tagName).toBe("MARK");
    expect(screen.getByText(/找到 1 项/)).toBeTruthy();
    expect(searched.at(-1)).toBe("体检");
    // Nothing of the open folder is shown, so nothing is acted on.
    expect(screen.queryByRole("row", { name: /笔记\.txt/ })).toBeNull();
    expect(screen.getByRole("button", { name: "删除" }).hasAttribute("disabled")).toBe(true);

    await user.click(match);
    const path = await screen.findByRole("navigation", { name: "当前路径" });
    await waitFor(() => expect(within(path).getByRole("button", { name: "医疗" })).toBeTruthy());
    expect(within(path).getByRole("button", { name: "家庭" })).toBeTruthy();
    const row = await screen.findByRole("row", { name: /2024体检报告\.pdf/ });
    expect(row.getAttribute("aria-selected")).toBe("true");
    expect((screen.getByLabelText("搜索所有空间") as HTMLInputElement).value).toBe("");
  });

  it("opens a match from a receipt target as an ordinary folder", async () => {
    serve({
      spaces: [ownSpace, sharedSpace],
      entries: [notes, family, medical, report],
      found: () => [{ ...report, folders: [{ id: medical.id, name: medical.name }] }],
    });
    const user = userEvent.setup();
    renderFiles({ spaceId: ownSpace.id, spaceKind: "private", folders: [], receiptTarget: true });
    await screen.findByRole("row", { name: /笔记\.txt/ });
    await user.click(screen.getByRole("button", { name: "所有空间" }));
    await user.type(screen.getByLabelText("搜索所有空间"), "体检");
    const match = await screen.findByRole("button", { name: /2024体检报告\.pdf/ });
    server.use(
      http.get("/api/v1/spaces/{spaceId}/entries", ({ response }) =>
        response.untyped(Response.json(apiError("request_failed"), { status: 503 })),
      ),
    );
    await user.click(match);
    expect(await screen.findByRole("alert")).not.toHaveTextContent("核对目标");
  });

  it("says when nothing matched and when the search failed", async () => {
    serve({ spaces: [ownSpace], entries: [notes] });
    const user = userEvent.setup();
    renderFiles();
    await screen.findByRole("row", { name: /笔记\.txt/ });
    await user.click(screen.getByRole("button", { name: "所有空间" }));
    await user.type(screen.getByLabelText("搜索所有空间"), "没有");
    expect(await screen.findByText("没有找到“没有”")).toBeTruthy();

    server.use(
      http.get("/api/v1/files/search", ({ response }) =>
        response(422).json(apiError("validation_failed", "搜索词太长")),
      ),
    );
    await user.type(screen.getByLabelText("搜索所有空间"), "了");
    expect(await screen.findByText("搜索词需要 1 到 100 个字")).toBeTruthy();

    server.use(
      http.get("/api/v1/files/search", ({ response }) =>
        response(429).json(apiError("search_busy", "too many searches at once")),
      ),
    );
    await user.type(screen.getByLabelText("搜索所有空间"), "吗");
    expect(await screen.findByText("同时进行的搜索太多，请稍后再试")).toBeTruthy();

    // Turning the scope off goes back to filtering the open folder.
    await user.click(screen.getByRole("button", { name: "所有空间" }));
    expect(screen.queryByRole("list", { name: "搜索结果" })).toBeNull();
    expect(screen.getByLabelText("搜索当前目录")).toBeTruthy();
  });

  it("asks again when the member refreshes the results", async () => {
    // The search runs before the report arrives, as after an upload, a
    // change over SMB or the index catching up.
    let arrived = false;
    const searched: string[] = [];
    serve({
      spaces: [ownSpace, sharedSpace],
      entries: [notes],
      found: (q) => {
        searched.push(q);
        return arrived ? [{ ...report, folders: [] }] : [];
      },
    });
    const user = userEvent.setup();
    renderFiles();
    await screen.findByRole("row", { name: /笔记\.txt/ });
    await user.click(screen.getByRole("button", { name: "所有空间" }));
    await user.type(screen.getByLabelText("搜索所有空间"), "体检");
    // The search for the whole query has been answered, not a keystroke's.
    await waitFor(() => {
      expect(searched.at(-1)).toBe("体检");
      expect(screen.getByText("没有找到“体检”").closest("[aria-busy]")?.getAttribute("aria-busy")).toBe("false");
    });

    arrived = true;
    await user.click(screen.getByRole("button", { name: "刷新文件列表" }));
    const results = await screen.findByRole("list", { name: "搜索结果" });
    expect(within(results).getByRole("button", { name: /2024体检报告\.pdf/ })).toBeTruthy();
  });

  it("waits for typing to pause before the first search too", async () => {
    const searched: string[] = [];
    serve({
      spaces: [ownSpace, sharedSpace],
      entries: [notes],
      found: (q) => {
        searched.push(q);
        return [];
      },
    });
    const user = userEvent.setup();
    renderFiles();
    await screen.findByRole("row", { name: /笔记\.txt/ });
    await user.click(screen.getByRole("button", { name: "所有空间" }));
    const box = screen.getByLabelText("搜索所有空间");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.change(box, { target: { value: "体" } });
      await act(() => vi.advanceTimersByTimeAsync(200));
      fireEvent.change(box, { target: { value: "体检" } });
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(searched).toEqual([]);
      await act(() => vi.advanceTimersByTimeAsync(100));
    } finally {
      vi.useRealTimers();
    }
    expect(await screen.findByText("没有找到“体检”")).toBeTruthy();
    expect(searched).toEqual(["体检"]);
  });

  it("says that a search was cut short when it found nothing", async () => {
    serve({ spaces: [ownSpace], entries: [notes] });
    server.use(
      http.get("/api/v1/files/search", ({ response }) =>
        response(200).json({ items: [], truncated: true, indexing: true }),
      ),
    );
    const user = userEvent.setup();
    renderFiles();
    await screen.findByRole("row", { name: /笔记\.txt/ });
    await user.click(screen.getByRole("button", { name: "所有空间" }));
    await user.type(screen.getByLabelText("搜索所有空间"), "ti");
    expect(await screen.findByText("没有找到“ti”")).toBeTruthy();
    expect(screen.getByText(/没有查完所有名称/).textContent).toBe(
      "没有查完所有名称，输入更多字再试；文件名索引尚未建完，结果可能不全",
    );
  });

  it("folds width, says what it left out and opens a folder that matched", async () => {
    const backup = folder("IMG 备份", { id: "folder:backup", spaceId: sharedSpace.id, parentId: family.id });
    serve({ spaces: [ownSpace, sharedSpace], entries: [notes, family, backup] });
    const searched: string[] = [];
    server.use(
      http.get("/api/v1/files/search", ({ query, response }) => {
        searched.push(query.get("q") ?? "");
        return response(200).json({
          items: [{ ...backup, folders: [{ id: family.id, name: family.name }] }],
          truncated: true,
          indexing: true,
        });
      }),
    );
    const user = userEvent.setup();
    renderFiles();
    await screen.findByRole("row", { name: /笔记\.txt/ });
    await user.click(screen.getByRole("button", { name: "所有空间" }));
    await user.type(screen.getByLabelText("搜索所有空间"), "ＩＭＧ");

    const results = await screen.findByRole("list", { name: "搜索结果" });
    const match = within(results).getByRole("button", { name: /IMG 备份/ });
    // Full-width letters match as the server folds them. A loaded machine
    // may let a keystroke's pause pass, so only the last query is checked.
    expect((await within(match).findByText("IMG")).tagName).toBe("MARK");
    await waitFor(() => expect(searched.at(-1)).toBe("ＩＭＧ"));
    const footer = screen.getByText(/找到 1 项/);
    expect(footer.textContent).toContain("匹配的项目较多");
    expect(footer.textContent).toContain("文件名索引尚未建完");
    // Nothing is made, pasted or uploaded into the folder the results hide.
    expect(screen.getByRole("button", { name: "新建" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "上传到当前目录" })).toBeNull();

    await user.click(match);
    const path = await screen.findByRole("navigation", { name: "当前路径" });
    await waitFor(() => expect(within(path).getByRole("button", { name: "IMG 备份" })).toBeTruthy());
    expect(within(path).getByRole("button", { name: "家庭" })).toBeTruthy();
    // The list takes the focus, so its keys work at once.
    const list = screen.getByRole("table", { name: "文件列表" }).parentElement;
    await waitFor(() => expect(document.activeElement).toBe(list));
  });

  it("hides a folder form opened before the search and marks decomposed names", async () => {
    const menu = entry("Cafe\u0301 menu.pdf", { id: "file:menu", spaceId: sharedSpace.id });
    serve({ spaces: [ownSpace, sharedSpace], entries: [notes, menu], found: () => [{ ...menu, folders: [] }] });
    const user = userEvent.setup();
    renderFiles();
    await screen.findByRole("row", { name: /笔记\.txt/ });
    await user.click(screen.getByRole("button", { name: "新建" }));
    expect(screen.getByRole("form", { name: "新建文件夹" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "所有空间" }));
    await user.type(screen.getByLabelText("搜索所有空间"), "café");
    const results = await screen.findByRole("list", { name: "搜索结果" });
    // Nothing is made in the folder the results hide.
    expect(screen.queryByRole("form", { name: "新建文件夹" })).toBeNull();
    // A name from macOS keeps its letter and accent apart; both are marked.
    await waitFor(() => expect(within(results).getByText("Cafe\u0301").tagName).toBe("MARK"));
  });
});

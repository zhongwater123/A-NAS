import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SharesProvider } from "../shares/SharesProvider";
import { entry, type FilesOptions, filesHandlers, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { apiError, http, server } from "../test/server";
import { transferStore } from "../transfers/store";
import { FilePanel } from "./FilePanel";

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

function renderFiles() {
  render(
    <SharesProvider userId="user:owner" active={false} onOpen={() => undefined}>
      <FilePanel
        userID="user:owner"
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

    // Turning the scope off goes back to filtering the open folder.
    await user.click(screen.getByRole("button", { name: "所有空间" }));
    expect(screen.queryByRole("list", { name: "搜索结果" })).toBeNull();
    expect(screen.getByLabelText("搜索当前目录")).toBeTruthy();
  });
});

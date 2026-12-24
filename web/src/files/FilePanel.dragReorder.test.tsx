import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { SharesProvider } from "../shares/SharesProvider";
import { entry, filesHandlers, sharedSpace } from "../test/handlers/files";
import { sharesHandlers } from "../test/handlers/shares";
import { server } from "../test/server";
import { FilePanel } from "./FilePanel";

it("retires a manual reorder gesture when filtering interrupts the view", async () => {
  server.use(
    ...filesHandlers({
      spaces: [sharedSpace],
      entries: [entry("alpha.txt", { id: "a" }), entry("beta.txt", { id: "b" }), entry("gamma.txt", { id: "c" })],
    }),
    ...sharesHandlers(),
  );
  localStorage.clear();
  const user = userEvent.setup();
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
  const item = (id: string) => document.querySelector<HTMLElement>(`[data-file-item="${id}"]`)!;
  const order = () =>
    Array.from(document.querySelectorAll<HTMLElement>("[data-file-item]")).map((row) => row.dataset.fileItem);
  await waitFor(() => expect(order()).toEqual(["a", "b", "c"]));
  await user.selectOptions(screen.getByLabelText("排序方式"), "manual");
  const dataTransfer = { types: ["text/plain"], setData: vi.fn(), effectAllowed: "", dropEffect: "" };
  fireEvent.dragStart(item("a"), { dataTransfer });
  fireEvent.dragOver(item("c"), { dataTransfer });
  expect(item("c")).toHaveAttribute("data-drop-target", "true");
  const filter = screen.getByLabelText("搜索当前目录");
  await user.type(filter, "gamma");
  expect(item("c").draggable).toBe(false);
  expect(item("c")).not.toHaveAttribute("data-drop-target");
  await user.clear(filter);
  expect(order()).toEqual(["a", "b", "c"]);
  fireEvent.drop(item("c"), { dataTransfer });
  expect(order()).toEqual(["a", "b", "c"]);
  fireEvent.dragStart(item("a"), { dataTransfer });
  fireEvent.dragOver(item("c"), { dataTransfer });
  fireEvent.drop(item("c"), { dataTransfer });
  expect(order()).toEqual(["b", "c", "a"]);
});

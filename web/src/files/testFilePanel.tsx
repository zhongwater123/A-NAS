import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, vi } from "vitest";

import type { FileEntry } from "../api.generated";
import { SharesProvider } from "../shares/SharesProvider";
import { entry, type FilesOptions, filesHandlers, folder, ownSpace, sharedSpace } from "../test/handlers/files";
import { sharesHandlers } from "../test/handlers/shares";
import { trashItem } from "../test/handlers/trash";
import { apiError, http, server } from "../test/server";
import { transferStore } from "../transfers/store";
import { FilePanel } from "./FilePanel";
import type { FileLocationIntent } from "./model";

// The file manager on a NAS that keeps files, for the tests of the window.

export function setupFilePanel() {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    transferStore.reset();
    vi.restoreAllMocks();
  });
}

export const lost = () => HttpResponse.error();
export const refusal = (status: number, code: string) => HttpResponse.json(apiError(code), { status });
export const unavailable = () => refusal(423, "volume_unavailable");
export const unavailableText = "数据卷当前不可用，请检查存储状态后重试";

type Reply = () => Response | undefined | Promise<Response | undefined>;
interface PanelOptions extends FilesOptions {
  // The folder another window asks for.
  intent?: FileLocationIntent;
  // onSpaces may answer a read of the spaces in another way.
  onSpaces?: Reply;
}

// openFiles shows the file manager, in the shared space unless spaces starts
// with another. The NAS lists what nas.entries holds at the time, or gives
// nas.answer instead; nas.reads are the folders and spaces read, in order.
export function openFiles(
  entries: FileEntry[],
  { spaces = [sharedSpace, ownSpace], intent, onSpaces, ...options }: PanelOptions = {},
) {
  const nas = { entries, answer: undefined as Reply | undefined, reads: [] as string[] };
  server.use(
    http.get("/api/v1/spaces", async ({ response }) => {
      const answer = await onSpaces?.();
      return answer && response.untyped(answer);
    }),
    http.get("/api/v1/spaces/{spaceId}/entries", async ({ params, query, response }) => {
      nas.reads.push(query.get("parentId") || params.spaceId);
      const answer = await nas.answer?.();
      return answer && response.untyped(answer);
    }),
    ...filesHandlers({ spaces, entries, ...options }),
    ...sharesHandlers(),
  );
  const windows = {
    onIntentHandled: vi.fn(),
    onOpenTransfers: vi.fn(),
    onOpenPhotos: vi.fn(),
    onOpenMedia: vi.fn(),
    onOpenMusic: vi.fn(),
  };
  const panel = (asked?: FileLocationIntent) => (
    <SharesProvider userId="user:owner" active={false} onOpen={() => undefined}>
      <div data-window-id="files">
        <FilePanel userID="user:owner" intent={asked} {...windows} />
      </div>
    </SharesProvider>
  );
  const { rerender, unmount } = render(panel(intent));
  const show = (asked: FileLocationIntent) => rerender(panel(asked));
  return { user: userEvent.setup(), nas, windows, unmount, show };
}
export type Files = ReturnType<typeof openFiles>;

export type Write = {
  write: "copy" | "move" | "create" | "trash";
  id?: string;
  spaceId?: string;
  parentId?: string;
  name?: string;
};
type Answer = (write: Write, nas: Files["nas"]) => Response | undefined | Promise<Response | undefined | void> | void;

// acceptWrites changes nas.entries as the server would and returns every
// request it got. before may hold a request, or answer it with nothing
// written; after may answer one in another way once it was written.
export function acceptWrites({ nas }: Pick<Files, "nas">, { before, after }: { before?: Answer; after?: Answer } = {}) {
  const sent: Write[] = [];
  let placements = 0;
  const answer = async <T,>(request: Write, write: () => T | Response) => {
    sent.push(request);
    const refused = await before?.(request, nas);
    if (refused) return refused;
    const done = write();
    return (await after?.(request, nas)) ?? done;
  };
  const taken = (spaceId: string, parentId: string, name: string, but?: FileEntry) =>
    nas.entries.some(
      (item) =>
        item !== but &&
        item.spaceId === spaceId &&
        (item.parentId ?? "") === parentId &&
        item.name.toLowerCase() === name.toLowerCase(),
    );
  const place = ({ write, id, spaceId, parentId = "", name = "" }: Write) => {
    const source = nas.entries.find((item) => item.id === id);
    if (!source) return refusal(404, "not_found");
    const target = spaceId ?? source.spaceId;
    if (taken(target, parentId, name, write === "move" ? source : undefined)) return refusal(409, "name_conflict");
    const stays = write === "move" && target === source.spaceId;
    const placed = {
      ...source,
      id: stays ? source.id : `placed:${++placements}`,
      spaceId: target,
      parentId: parentId || undefined,
      name,
    };
    if (write === "move") nas.entries.splice(nas.entries.indexOf(source), 1);
    nas.entries.push(placed);
    return placed;
  };
  server.use(
    http.post("/api/v1/files/{fileId}/copies", async ({ params, request, response }) => {
      const write = { write: "copy", id: params.fileId, ...(await request.json()) } as const;
      const placed = await answer(write, () => place(write));
      return placed instanceof Response ? response.untyped(placed) : response(201).json(placed);
    }),
    http.patch("/api/v1/files/{fileId}", async ({ params, request, response }) => {
      const write = { write: "move", id: params.fileId, ...(await request.json()) } as const;
      const placed = await answer(write, () => place(write));
      return placed instanceof Response ? response.untyped(placed) : response(200).json(placed);
    }),
    http.post("/api/v1/spaces/{spaceId}/directories", async ({ params: { spaceId }, request, response }) => {
      const { name, parentId = "" } = await request.json();
      const created = await answer({ write: "create", spaceId, parentId, name }, () => {
        if (taken(spaceId, parentId, name)) return refusal(409, "name_conflict");
        const made = folder(name, { spaceId, parentId: parentId || undefined });
        nas.entries.push(made);
        return made;
      });
      return created instanceof Response ? response.untyped(created) : response(201).json(created);
    }),
    http.delete("/api/v1/files/{fileId}", async ({ params: { fileId }, response }) => {
      const binned = await answer({ write: "trash", id: fileId }, () => {
        const at = nas.entries.findIndex((item) => item.id === fileId);
        const [item] = nas.entries.splice(at, 1);
        return trashItem(item.name, { entryId: item.id, spaceId: item.spaceId, kind: item.kind });
      });
      return binned instanceof Response ? response.untyped(binned) : response(200).json(binned);
    }),
  );
  return sent;
}

// inside is a file in a folder of the shared space.
export const inside = (parent: FileEntry, name: string) => entry(name, { parentId: parent.id });

export const button = (name: string | RegExp) => screen.getByRole("button", { name });
// list is what scrolls and has the keys; row waits for the row of a file.
export const list = () => screen.getByRole("table", { name: "文件列表" }).parentElement!;
export const row = (name: string) => screen.findByRole("row", { name: (label) => label.includes(name) });
export const details = () => within(screen.getByRole("complementary", { name: "详细信息" }));
export const search = () => screen.getByRole("searchbox", { name: "搜索当前目录" });
export const spaceInTree = (name: "个人空间 owner" | "共享空间 共享") =>
  within(screen.getByRole("complementary", { name: "目录树" })).getByRole("button", { name });

// names are those the list or the icons show, selected those of them that are selected.
const items = () => [...document.querySelectorAll<HTMLElement>("[data-file-item]")];
const nameOf = (item: HTMLElement) =>
  Array.from(item.querySelector("strong")!.childNodes, (node) => (node instanceof Text ? node.data : "")).join("");
export const names = () => items().map(nameOf);
export const selected = () =>
  items()
    .filter((item) => item.getAttribute("aria-selected") === "true")
    .map(nameOf);

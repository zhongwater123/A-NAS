import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type HttpHandler, HttpResponse } from "msw";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, vi } from "vitest";

import { setSession } from "../api/client";
import type { PhotoAsset, PhotoLibrary } from "../api.generated";
import { session } from "../test/fixtures";
import { album, type PhotosOptions, photosHandlers, privateLibrary, sharedLibrary } from "../test/handlers/photos";
import { sizedScrollers } from "../test/layout";
import { apiError, http, pathOf, server } from "../test/server";
import { PhotosPanel } from "./PhotosPanel";

export const trip = album("album:trip", "旅行");

// What the window asked the photo service for in this test, in order: the
// paths it read, and each change with its method and JSON body.
export const reads: string[] = [];
export const writes: string[] = [];
const recorder = http.untyped.all("*", async ({ request }) => {
  if (request.method === "GET") {
    reads.push(pathOf(request));
    return;
  }
  const json = request.headers.get("Content-Type")?.includes("json");
  const body = json ? ` ${await request.clone().text()}` : "";
  writes.push(`${request.method} ${pathOf(request)}${body}`);
});

// serve answers the photos window from what options hold, with the test's own
// handlers ahead of that.
export function serve(options: PhotosOptions, ...handlers: HttpHandler[]) {
  server.use(...photosHandlers(options));
  server.use(recorder, ...handlers);
}

// refuse answers with an error, for response.untyped where the contract does not name the status.
export const refuse = (status: number, code: string) => HttpResponse.json(apiError(code), { status });

// setupPhotosPanel signs alice in for each test of the file and cleans up.
export function setupPhotosPanel() {
  // The photo scroller lays out only with some size.
  sizedScrollers();
  beforeEach(() => {
    reads.length = 0;
    writes.length = 0;
    setSession(session({ id: "user:alice", username: "alice", role: "member" }, { csrfToken: "csrf-photo" }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    setSession();
  });
}

// openPhotos opens alice's photos window, or the one props describe.
export function openPhotos(props: Partial<ComponentProps<typeof PhotosPanel>> = {}) {
  const user = userEvent.setup(vi.isFakeTimers() ? { advanceTimers: vi.advanceTimersByTime } : {});
  const panel = render(<PhotosPanel userId="user:alice" userName="alice" isAdmin={false} {...props} />);
  return { user, ...panel };
}
export type User = ReturnType<typeof userEvent.setup>;

// mine holds photos in alice's own library.
export const mine = (photos: () => PhotoAsset[]) => ({ [privateLibrary.id]: photos });

// An administrator who has a library of her own and views alice's under a grant.
export const admin = { userId: "user:admin", userName: "admin", isAdmin: true };
export const viewed: PhotoLibrary = {
  ...privateLibrary,
  ownerName: "alice",
  viewing: { grantId: "viewing:7", expiresAt: "2099-01-01T00:00:00Z" },
};
export const adminLibraries = () => [
  { ...privateLibrary, id: "library:admin", ownerUserId: "user:admin", ownerName: "admin" },
  sharedLibrary,
  viewed,
];

export const press = async (user: User, name: string | RegExp) =>
  user.click(await screen.findByRole("button", { name }));
export const openPhoto = (user: User, name: string) => press(user, `查看 ${name}`);
export const choose = async (user: User, ...names: string[]) => {
  for (const name of names) await user.click(await screen.findByRole("checkbox", { name: `选择 ${name}` }));
};
export const dialog = async (name: string) => within(await screen.findByRole("dialog", { name }));
export const viewer = (name: string) => dialog(`查看 ${name}`);
export const sidebar = async () => within(await screen.findByRole("navigation", { name: "相册导航" }));

// shown are the names of the photos in the grid, in order.
export const shown = () =>
  within(screen.getByRole("main"))
    .queryAllByRole("button", { name: /^查看 / })
    .map((tile) => tile.getAttribute("aria-label")!.slice(3));
// tileOf is a photo's tile in the grid: its button, its check and its badges.
export const tileOf = (name: string) =>
  screen.getByRole("button", { name: `查看 ${name}` }).closest<HTMLElement>("[data-asset-id]")!;

// pickFiles answers each file picker the window opens with files().
export function pickFiles(files: () => File[]) {
  vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
    if (this.type !== "file") return;
    Object.defineProperty(this, "files", { value: files() });
    this.dispatchEvent(new Event("change"));
  });
}

// downloads records the links the browser is sent to, each with the name it is saved as.
export function downloads() {
  const links: string[][] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    links.push([this.getAttribute("href")!, this.download]);
  });
  return links;
}

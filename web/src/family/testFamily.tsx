import { type BoundFunctions, type queries, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type HttpHandler, HttpResponse } from "msw";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { type FamilyOptions, familyBaby, familyHandlers, familyOverview } from "../test/handlers/family";
import { apiError, formOf, http, pathOf, server } from "../test/server";
import { FamilyPanel } from "./FamilyPanel";

// What this test read, and what it wrote: each write with its JSON body, or
// with the fields of its form, a file by its name.
export const reads: string[] = [];
export const writes: Array<[string, unknown?]> = [];
const recorder = http.untyped.all("*", async ({ request }) => {
  const path = decodeURIComponent(pathOf(request));
  if (request.method === "GET") {
    reads.push(path);
    return;
  }
  const type = request.headers.get("Content-Type") ?? "";
  const write = `${request.method} ${path}`;
  if (type.includes("json")) writes.push([write, await request.clone().json()]);
  else if (type.includes("form-data")) writes.push([write, fieldsOf(formOf(request))]);
  else writes.push([write]);
});
const fieldsOf = (form: FormData) =>
  Object.fromEntries([...form].map(([name, value]) => [name, typeof value === "string" ? value : value.name]));

// serveUploads stands in for XMLHttpRequest, which uploads use to report their
// progress and whose form MSW cannot read. It records each upload with the
// other writes and answers it with the status and body answer gives its form.
export function serveUploads(answer: (form: FormData) => [number, unknown]) {
  class Upload {
    upload = {};
    status = 0;
    responseText = "";
    onload = () => {};
    private path = "";
    open(method: string, path: string) {
      this.path = `${method} ${decodeURIComponent(path)}`;
    }
    setRequestHeader() {}
    send(form: FormData) {
      writes.push([this.path, fieldsOf(form)]);
      const [status, body] = answer(form);
      queueMicrotask(() => {
        this.status = status;
        this.responseText = JSON.stringify(body);
        this.onload();
      });
    }
  }
  vi.stubGlobal("XMLHttpRequest", Upload);
}

// The end of the album is always in view, as in a window taller than its
// photos; nothing else ever scrolls into view, so records stay as motion
// first draws them and recordings never decode.
class Edge {
  constructor(private notify: (entries: Array<{ isIntersecting: boolean }>) => void) {}
  observe(target: Element) {
    if (String(target.className).includes("fc-album-end"))
      queueMicrotask(() => this.notify([{ isIntersecting: true }]));
  }
  unobserve() {}
  disconnect() {
    this.notify = () => {};
  }
}

// Radix's menus use pointer capture, which jsdom does not have.
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.releasePointerCapture ??= () => undefined;
Element.prototype.scrollIntoView ??= () => undefined;

// setupFamily signs mom in, a guardian, for each test of the file. The NAS LAN
// entry is HTTP: getRandomValues exists, randomUUID does not. Every test runs
// as there; the window once failed on LAN HTTP alone.
export function setupFamily() {
  const getRandomValues = crypto.getRandomValues.bind(crypto);
  beforeEach(() => {
    reads.length = 0;
    writes.length = 0;
    setSession(session({ id: "user:mom", username: "mom", role: "member" }));
    vi.stubGlobal("crypto", { getRandomValues });
    vi.stubGlobal("IntersectionObserver", Edge);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: () => undefined });
  });
  afterEach(() => {
    setSession();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
}

// The second baby of the family has no nickname.
export const second = familyBaby({ id: "baby_2", name: "二宝", nickname: "" });
export const twoBabies = () => familyOverview({ babies: [familyBaby(), second] });

// serve answers what the window reads with family, read again at each request
// so that a test changes the answers in it, and an empty message wall. The
// test's own handlers answer before that.
export function serve(family: FamilyOptions = {}, ...handlers: HttpHandler[]) {
  const wall = http.get("/api/v1/family/babies/{babyId}/wall", ({ response }) => response(200).json({ items: [] }));
  server.use(recorder, ...handlers, wall, ...familyHandlers(family));
}

// refuse answers with an error, for response.untyped where the contract does not name the status.
export const refuse = (status: number, code: string) => HttpResponse.json(apiError(code), { status });
// failing refuses the next read of path; accepted answers any write without a body.
export const failing = (path: string) =>
  http.untyped.get(`*${path}`, () => refuse(503, "family_unavailable"), { once: true });
export const unavailable = "家庭中心暂时不可用，请稍后再试";
export const accepted = http.untyped.all("*", ({ request }) =>
  request.method === "GET" ? undefined : new HttpResponse(null, { status: 204 }),
);

type Props = ComponentProps<typeof FamilyPanel>;
// openFamily opens the window; ask then points it somewhere, as a desktop notice does.
export function openFamily(props: Partial<Props> = {}) {
  const view = (more?: Partial<Props>) => <FamilyPanel userId="user:mom" onShowPhoto={vi.fn()} {...props} {...more} />;
  const panel = render(view());
  return { ask: (intent: Props["intent"]) => panel.rerender(view({ intent })) };
}

export type Place = BoundFunctions<typeof queries>;
export const press = async (place: Place, name: string) => userEvent.click(await place.findByRole("button", { name }));
// choose takes an item of the menu a button opens.
export async function choose(place: Place, menu: string, item: string) {
  await press(place, menu);
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
}
export const dialogOf = async (name: string) => within(await screen.findByRole("dialog", { name }));

export const openBoard = async (name: string) => userEvent.click(await screen.findByRole("tab", { name }));
export const shownBoard = () => screen.getByRole("tab", { selected: true, hidden: true }).textContent;
export const sideOf = (baby: string) => screen.findByRole("complementary", { name: `${baby}的资料` });
// compose opens the editor for a new record from 记一笔 in the side panel.
export async function compose(kind: string, title = `记录${kind}`) {
  await press(within(await sideOf("小米粒")), kind);
  return dialogOf(title);
}
export const dropped = (...files: File[]) => ({ dataTransfer: { files, types: ["Files"] } });

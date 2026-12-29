import { type BoundFunctions, type queries, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type HttpHandler, HttpResponse } from "msw";
import { afterEach, beforeEach, vi } from "vitest";

import { setSession } from "../api/client";
import type { FeedbackItem } from "../api.generated";
import { forgetPeople } from "../people/people";
import { session } from "../test/fixtures";
import { feedbackHandlers } from "../test/handlers/feedback";
import { apiError, formOf, http, pathOf, server } from "../test/server";
import { FeedbackChannel } from "./FeedbackChannel";

// What this test read, and what it wrote: each write with its JSON body, or
// with the fields of its form and the types of the images in it.
export const reads: string[] = [];
export const writes: Array<[string, unknown?]> = [];
const recorder = http.untyped.all("*", async ({ request }) => {
  if (request.method === "GET") {
    reads.push(pathOf(request));
    return;
  }
  const write = `${request.method} ${pathOf(request)}`;
  const type = request.headers.get("Content-Type") ?? "";
  if (type.includes("json")) writes.push([write, await request.clone().json()]);
  else if (type.includes("form-data")) writes.push([write, fieldsOf(formOf(request))]);
  else writes.push([write]);
});
const fieldsOf = (form: FormData) => ({
  text: form.get("text"),
  version: form.get("version"),
  keep: form.getAll("keep"),
  images: form.getAll("image").map((image) => (image as File).type),
});

// setupFeedback signs the owner in for each test of the file and cleans up.
export function setupFeedback() {
  beforeEach(() => {
    reads.length = 0;
    writes.length = 0;
    setSession(session());
    // jsdom has no object URLs.
    let previews = 0;
    Object.assign(URL, { createObjectURL: vi.fn(() => `blob:${++previews}`), revokeObjectURL: vi.fn() });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setSession();
    forgetPeople();
    localStorage.clear();
  });
}

// serve answers the list with items, or with what items returns at each read,
// and lets the test's own handlers answer before that.
export function serve(items: FeedbackItem[] | (() => FeedbackItem[]), ...handlers: HttpHandler[]) {
  server.use(...feedbackHandlers(typeof items === "function" ? items : () => items));
  server.use(recorder, ...handlers);
}

// refuse answers with an error, for response.untyped where the contract does not name the status.
export const refuse = (status: number, code: string) => HttpResponse.json(apiError(code), { status });

type Place = BoundFunctions<typeof queries>;
export const press = (place: Place, name: string) => userEvent.click(place.getByRole("button", { name }));
export const choose = async (place: Place, tab: string) =>
  userEvent.click(await place.findByRole("tab", { name: tab }));

// The panel's code loads the first time it opens, so it shows a moment after the click.
export async function openPanel() {
  await userEvent.click(await screen.findByRole("button", { name: /^问题反馈(，\d+ 条待处理)?$/ }));
  return within(await screen.findByRole("dialog", { name: "问题反馈" }));
}
export async function showPanel(...served: Parameters<typeof serve>) {
  serve(...served);
  render(<FeedbackChannel />);
  return openPanel();
}

// The text of an item or a comment as the list shows it, not the draft in an
// editor's text box.
export const shown = { ignore: "textarea" };
export const cardOf = async (text: string) => within((await screen.findByText(text, shown)).closest("li")!);

export const picture = (type: string, name = "shot") => new File([type], name, { type: `image/${type}` });
export const pasted = (...files: File[]) => ({ clipboardData: { files, types: ["Files"] } });

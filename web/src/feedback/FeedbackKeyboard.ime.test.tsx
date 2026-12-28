import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type Draft, useFeedbackDraft } from "./draft";
import { FeedbackEditor } from "./FeedbackEditor";
import { FeedbackPanel } from "./FeedbackPanel";

const forbidden = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("Inert test: unexpected external action");
  }),
);
vi.mock("./api", () => ({
  MAX_IMAGES: 6,
  MAX_IMAGE_BYTES: 10_000_000,
  MAX_TEXT: 5000,
  IMAGE_TYPES: [],
  createFeedback: forbidden,
  deleteFeedback: forbidden,
  editFeedback: forbidden,
  describeFeedbackError: forbidden,
  feedbackImageURL: forbidden,
  resolveFeedback: forbidden,
}));
vi.mock("./capture", () => ({ FEEDBACK_UI: "data-feedback-ui", captureDesktop: forbidden }));
vi.mock("./Lightbox", () => ({ Lightbox: forbidden }));
vi.mock("./FeedbackThread", () => ({ FeedbackThread: forbidden }));
vi.mock("./EditConflict", () => ({ EditConflict: forbidden }));
vi.mock("../api/client", () => ({ APIError: Error }));
vi.mock("../people/people", () => ({ nameOfAccount: forbidden, person: forbidden, usePeople: forbidden }));
vi.mock("../people/PersonAvatar", () => ({ PersonAvatar: forbidden }));

const draft: Draft = { text: "合成文字", added: [] };
const methods = [{ isComposing: true }, { keyCode: 229 }];

const parentKey = vi.fn();
afterEach(() => {
  document.removeEventListener("keydown", parentKey);
  parentKey.mockClear();
  if (forbidden.mock.calls.length) throw new Error("Inert test: unexpected external action");
});

function editor() {
  const onCancel = vi.fn();
  const onSubmit = vi.fn();
  document.addEventListener("keydown", parentKey);
  render(
    <FeedbackEditor
      label="编辑"
      draft={draft}
      onChange={vi.fn()}
      placeholder="文字"
      submitLabel="保存"
      busy={false}
      onSubmit={onSubmit}
      onCancel={onCancel}
      onPreview={forbidden}
    />,
  );
  return { field: screen.getByRole("textbox", { name: "编辑内容" }), onCancel, onSubmit, parentKey };
}

function Panel({ onClose }: { onClose: () => void }) {
  const composer = useFeedbackDraft();
  return (
    <FeedbackPanel
      id="synthetic"
      open
      items={[]}
      composer={composer}
      loadError=""
      onItems={forbidden}
      onRefresh={forbidden}
      onClose={onClose}
    />
  );
}

describe("feedback input-method keyboard ownership", () => {
  it.each(methods)("leaves composing panel Escape to the input method (%o)", (ime) => {
    const close = vi.fn();
    render(<Panel onClose={close} />);
    expect(fireEvent.keyDown(screen.getByRole("textbox", { name: "新反馈内容" }), { key: "Escape", ...ime })).toBe(
      true,
    );
    expect(close).not.toHaveBeenCalled();
    expect(forbidden).not.toHaveBeenCalled();
  });

  it.each(methods)("leaves composing edit Escape uncancelled and bubbling (%o)", (ime) => {
    const { field, onCancel, parentKey } = editor();
    expect(fireEvent.keyDown(field, { key: "Escape", ...ime })).toBe(true);
    expect(onCancel).not.toHaveBeenCalled();
    expect(parentKey).toHaveBeenCalledOnce();
  });

  it.each(
    methods.flatMap((ime) => [
      { ...ime, ctrlKey: true },
      { ...ime, metaKey: true },
    ]),
  )("leaves composing modified Enter unsubmitted and unprevented (%o)", (ime) => {
    const { field, onSubmit } = editor();
    expect(fireEvent.keyDown(field, { key: "Enter", ...ime })).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("ordinary panel Escape closes", () => {
    const close = vi.fn();
    render(<Panel onClose={close} />);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "新反馈内容" }), { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("ordinary edit Escape cancels without bubbling", () => {
    const { field, onCancel, parentKey } = editor();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(parentKey).not.toHaveBeenCalled();
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])(
    "ordinary modified Enter submits and prevents default (%o)",
    (modifier) => {
      const { field, onSubmit } = editor();
      expect(fireEvent.keyDown(field, { key: "Enter", ...modifier })).toBe(false);
      expect(onSubmit).toHaveBeenCalledOnce();
    },
  );
});

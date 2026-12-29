import { act, fireEvent, render, screen } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { FamilyBaby, FamilyRecord, FamilyRecordInput } from "./api";
import { Composer } from "./Composer";

const m = vi.hoisted(() => ({
  add: vi.fn<(id: string, input: FamilyRecordInput) => Promise<FamilyRecord>>(),
  patch: vi.fn<(id: string, input: FamilyRecordInput) => Promise<FamilyRecord>>(),
  get: vi.fn<(id: string) => Promise<FamilyRecord>>(),
  key: vi.fn<() => string>(),
  saved: vi.fn<(record: FamilyRecord) => void>(),
  forbidden: vi.fn(() => {
    throw new Error("Outside plain text scope");
  }),
}));
vi.mock("./api", () => ({
  addRecord: m.add,
  updateRecord: m.patch,
  getRecord: m.get,
  requestKey: m.key,
  addRecording: m.forbidden,
  getGrowth: m.forbidden,
  CustomVaccineCode: "unused",
  familyError: (error: unknown) => String(error),
}));
vi.mock("../api/errorMessages", () => ({ errorText: (error: unknown) => String(error) }));
vi.mock("../photos/api", () => ({ listPhotoLibraries: m.forbidden, uploadPhoto: m.forbidden }));
vi.mock("./LibraryPicker", () => {
  m.forbidden();
  return {};
});
vi.mock("./context", () => ({ useFamily: () => ({ overview: { babies: [] }, container: { current: null } }) }));
vi.mock("./parts", () => ({
  Field: ({ label, children }: { label: string; children: ReactNode }) => (
    <label>
      {label}
      {children}
    </label>
  ),
  Thumb: m.forbidden,
}));
vi.mock("./fromLibrary", () => ({
  maxPhotos: 0,
  toShared: async (picked: unknown[], sharedId: string, copies: Map<unknown, unknown>) => {
    if (picked.length || sharedId || copies.size) m.forbidden();
    return [];
  },
}));

const baby: FamilyBaby = {
  id: "fictional-baby",
  name: "演示",
  nickname: "",
  sex: "female",
  birthDate: "2020-01-01",
  age: { years: 0, months: 0, days: 0, totalMonths: 0 },
  avatarVersion: 0,
  version: 1,
  createdAt: "2020-01-01T00:00:00Z",
  createdBy: "fictional-writer",
};
const first = { text: "演示首稿", occurredOn: "2020-01-02" };
const next = { text: "演示修订稿", occurredOn: "2020-01-03" };
const other = { text: "另一次修订", occurredOn: "2020-01-04" };
function row(fields = first, version = 1): FamilyRecord {
  return {
    id: "fictional-record",
    babyId: baby.id,
    kind: "journal",
    ...fields,
    photos: [],
    authorId: "fictional-writer",
    authorName: "演示",
    createdAt: "2020-01-01T00:00:00Z",
    version,
    comments: [],
    reactions: [],
  };
}
const button = (name: string) => screen.getByRole("button", { name });
const input = () => screen.getByRole("textbox", { name: "内容" });
const date = () => screen.getByLabelText("日期");
function fill(fields: typeof first) {
  fireEvent.change(input(), { target: { value: fields.text } });
  fireEvent.change(date(), { target: { value: fields.occurredOn } });
}
async function submit(name = "保存") {
  await act(async () => {
    fireEvent.click(button(name));
  });
}
function retained(fields: typeof first) {
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(input()).toHaveValue(fields.text);
  expect(date()).toHaveValue(fields.occurredOn);
  expect(m.saved).not.toHaveBeenCalled();
}
function saved(record: FamilyRecord) {
  expect(m.saved).toHaveBeenCalledTimes(1);
  expect(m.saved).toHaveBeenCalledWith(record);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
}
function sameKey(fields: typeof first) {
  expect(m.add.mock.calls).toEqual([
    [baby.id, { ...first, kind: "journal", photos: [], requestKey: "journal-1" }],
    [baby.id, { ...fields, kind: "journal", photos: [], requestKey: "journal-1" }],
  ]);
}
beforeEach(() => {
  m.add.mockReset();
  m.patch.mockReset();
  m.get.mockReset();
  m.saved.mockClear();
  m.forbidden.mockClear();
  let n = 0;
  m.key.mockReset().mockImplementation(() => "journal-" + ++n);
});
afterEach(() => {
  if (m.forbidden.mock.calls.length) throw new Error("Outside plain text scope");
});
async function lost(receipt: FamilyRecord, fields = next) {
  m.add.mockRejectedValueOnce(new Error("虚构回执未收到")).mockResolvedValueOnce(receipt);
  function Owner() {
    const [open, setOpen] = useState(true);
    return open ? (
      <Composer
        baby={baby}
        draft={{ kind: "journal" }}
        onClose={() => setOpen(false)}
        onSaved={(record) => {
          m.saved(record);
          setOpen(false);
        }}
      />
    ) : null;
  }
  render(<Owner />);
  fill(first);
  await submit();
  retained(first);
  fill(fields);
  await submit();
  sameKey(fields);
}
async function confirmable() {
  await lost(row());
  retained(next);
  expect(screen.getByText(/即将更新的原日记/)).toHaveTextContent(first.occurredOn);
  expect(screen.getByText(first.text, { exact: true })).toBeInTheDocument();
  expect(m.patch).not.toHaveBeenCalled();
  expect(m.get).not.toHaveBeenCalled();
}
function pinnedPatch() {
  expect(m.patch.mock.calls).toEqual([[row().id, { ...next, version: 1 }]]);
  sameKey(next);
}

test.each([
  { label: "committed unchanged replay", fields: first },
  { label: "uncommitted changed retry", fields: next },
])("$label saves one receipt without an update", async ({ fields }) => {
  await lost(row(fields), fields);
  saved(row(fields));
  expect(m.patch).not.toHaveBeenCalled();
  expect(m.get).not.toHaveBeenCalled();
});
test("a changed retry does not dismiss the draft until confirmation updates the original version", async () => {
  await confirmable();
  m.patch.mockResolvedValueOnce(row(next, 2));
  await submit("确认更新这条日记");
  pinnedPatch();
  saved(row(next, 2));
  expect(m.get).not.toHaveBeenCalled();
});
test.each([
  { label: "same", fields: first },
  { label: "different", fields: other },
])("a newer live row with $label original text must not be overwritten", async ({ fields }) => {
  await lost(row(fields, 2));
  retained(next);
  expect(button("保存")).toBeDisabled();
  expect(m.patch).not.toHaveBeenCalled();
  expect(m.get).not.toHaveBeenCalled();
});
test("a lost update reply is confirmed by reading the same ID", async () => {
  await confirmable();
  m.patch.mockRejectedValueOnce(new Error("虚构更新回执丢失"));
  m.get.mockResolvedValueOnce(row(next, 2));
  await submit("确认更新这条日记");
  pinnedPatch();
  saved(row(next, 2));
  expect(m.get.mock.calls).toEqual([[row().id]]);
});
test("a failed readback retains the draft and retries only the read", async () => {
  await confirmable();
  m.patch.mockRejectedValueOnce(new Error("虚构更新回执丢失"));
  m.get.mockRejectedValueOnce(new Error("虚构读取失败")).mockResolvedValueOnce(row(next, 2));
  await submit("确认更新这条日记");
  retained(next);
  pinnedPatch();
  expect(m.get.mock.calls).toEqual([[row().id]]);
  await submit("核对保存结果");
  pinnedPatch();
  saved(row(next, 2));
  expect(m.get.mock.calls).toEqual([[row().id], [row().id]]);
});
test("a concurrent edit rejects the pinned update without replacing the new version", async () => {
  await confirmable();
  m.patch.mockRejectedValueOnce(new Error("虚构版本冲突"));
  m.get.mockResolvedValueOnce(row(other, 2));
  await submit("确认更新这条日记");
  pinnedPatch();
  retained(next);
  expect(m.get.mock.calls).toEqual([[row().id]]);
  expect(button("保存")).toBeDisabled();
});

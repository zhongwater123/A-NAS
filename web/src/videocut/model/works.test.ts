import { describe, expect, it } from "vitest";

import type { SelectionChange } from "../api/client";
import { VenusFake } from "../mocks/fake";
import { selected } from "./works";

const file = (name: string) => ({
  name,
  size: 1000,
  modifiedAt: "2026-11-20T08:00:00Z",
  read: true,
  duration: 8,
  width: 1920,
  height: 1080,
  takenAt: "2026-11-02T20:00:00+08:00",
});

// The first file of a project, unselected, as the page shows it once the
// changes made to it are applied.
function shown(changes: (fileId: string) => SelectionChange[]) {
  const work = new VenusFake({ advanceOnRead: false }).create("k", [file("a.mov"), file("b.mov")]).project;
  const id = work.files[0].id;
  const unselected = { ...work, files: work.files.map((f) => (f.id === id ? { ...f, selected: false } : f)) };
  return selected(unselected, changes(id)).files[0];
}

describe("勾选 and 星标 before the server answers", () => {
  it("can star an unchecked file", () => {
    expect(shown((id) => [{ fileId: id, starred: true }])).toMatchObject({ selected: false, starred: true });
  });

  it("keeps stars across bulk deselection", () => {
    expect(
      shown((id) => [
        { fileId: id, starred: true },
        { fileId: id, selected: false },
      ]),
    ).toMatchObject({ selected: false, starred: true });
  });

  it("keeps an unchecked file unchecked when its star is taken off", () => {
    expect(
      shown((id) => [
        { fileId: id, starred: true },
        { fileId: id, starred: false },
      ]),
    ).toMatchObject({ selected: false, starred: false });
  });
});

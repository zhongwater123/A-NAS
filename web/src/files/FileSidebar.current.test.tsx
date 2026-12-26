import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { Space } from "../api.generated";
import { FileSidebar } from "./FileSidebar";

describe("FileSidebar current folder", () => {
  const spaces: Space[] = [
    { id: "space-a", name: "示例甲", kind: "shared", createdAt: "2025-01-01T00:00:00Z" },
    { id: "space-b", name: "示例乙", kind: "shared", createdAt: "2025-01-01T00:00:00Z" },
  ];
  const trail = [
    { id: "first", name: "一级目录" },
    { id: "last", name: "二级目录" },
  ];
  function fixture() {
    return {
      spaces,
      spaceID: "space-a",
      collapsedSpaceIDs: [],
      trail: [],
      ownerName: () => "",
      canCreate: false,
      onCreateDirectory: vi.fn(),
      onToggleSpace: vi.fn(),
      onNavigate: vi.fn(),
      onOpenResource: vi.fn(),
    };
  }

  it("marks only the root or final visible folder when the trail changes", () => {
    const props = fixture();
    const { rerender } = render(<FileSidebar {...props} />);
    const nav = within(screen.getByRole("navigation"));
    expect(nav.getAllByRole("button", { current: "page" })).toEqual([nav.getByRole("button", { name: "根目录" })]);
    rerender(<FileSidebar {...props} trail={trail} />);
    const last = nav.getByRole("button", { name: "二级目录" });
    expect(nav.getAllByRole("button", { current: "page" })).toEqual([last]);
    last.focus();
    fireEvent.click(last);
    expect(last).toHaveFocus();
    expect(props.onNavigate).toHaveBeenCalledExactlyOnceWith(2);
    expect(props.onToggleSpace).not.toHaveBeenCalled();
  });

  it("does not mark space disclosures or folders hidden by a collapsed or inactive branch", () => {
    const props = fixture();
    const { rerender } = render(<FileSidebar {...props} trail={trail} collapsedSpaceIDs={["space-a"]} />);
    const nav = within(screen.getByRole("navigation"));
    expect(nav.queryAllByRole("button", { current: "page" })).toHaveLength(0);
    expect(nav.getAllByRole("button", { expanded: false })).toHaveLength(2);
    const disclosure = nav.getAllByRole("button", { expanded: false })[0];
    fireEvent.click(disclosure);
    expect(props.onToggleSpace).toHaveBeenCalledExactlyOnceWith(spaces[0]);
    expect(props.onNavigate).not.toHaveBeenCalled();
    rerender(<FileSidebar {...props} spaceID="space-b" />);
    expect(nav.getAllByRole("button", { current: "page" })).toEqual([nav.getByRole("button", { name: "根目录" })]);
    expect(nav.getAllByRole("button", { expanded: true })).toHaveLength(1);
    expect(nav.queryByRole("button", { name: "二级目录" })).not.toBeInTheDocument();
  });
});

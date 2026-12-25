import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { FileNavigationBar } from "./FileToolbar";

const defaults = {
  spaces: [],
  spaceID: "",
  trail: [],
  loading: false,
  ownerName: () => "",
  locationLabel: "",
  query: "",
  onQuery: () => {},
  onNavigate: () => {},
  onRefresh: () => {},
  onChooseSpace: () => {},
};

describe("FileNavigationBar breadcrumb presentation", () => {
  it("marks the root as current when there is no folder trail", () => {
    render(<FileNavigationBar {...defaults} locationLabel="示例" />);
    const path = screen.getByRole("navigation", { name: "当前路径" });
    expect(within(path).getByRole("button", { name: "示例", current: "page" })).toBeInTheDocument();
  });

  it("marks only the final folder and uses its search label", () => {
    const trail = [
      { id: "one", name: "一级" },
      { id: "two", name: "二级" },
    ];
    render(<FileNavigationBar {...defaults} locationLabel="示例" trail={trail} />);
    const path = screen.getByRole("navigation", { name: "当前路径" });
    expect(within(path).getAllByRole("button", { current: "page" })).toEqual([
      within(path).getByRole("button", { name: "二级" }),
    ]);
    expect(screen.getByRole("searchbox")).toHaveAttribute("placeholder", "在二级中搜索");
  });

  it("keeps the root name in the search label for the named root", () => {
    render(<FileNavigationBar {...defaults} locationLabel="示例" />);
    expect(screen.getByRole("searchbox")).toHaveAttribute("placeholder", "在示例中搜索");
  });
});

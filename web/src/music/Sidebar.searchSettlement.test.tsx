import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";

import type { Music } from "./context";
import { Sidebar } from "./Sidebar";
import { SearchField } from "./views";

// Sidebar reads only these inert collection flags in this fixture.
vi.mock("./context", async (original) => ({
  ...(await original<typeof import("./context")>()),
  useMusic: (): Pick<Music, "playlists" | "favoritesReady"> => ({ playlists: [], favoritesReady: false }),
}));

const noop = () => undefined;

function Fixture() {
  const [query, setQuery] = useState("原词");
  const searchRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <Sidebar
        place={{ kind: "search" }}
        query={query}
        searchRef={searchRef}
        libraryReady
        onRetryCatalog={noop}
        onReadScanStatus={noop}
        counts={{ tracks: 0, albums: 0, artists: 0, genres: 0, favorites: 0 }}
        onPlace={noop}
        onQuery={setQuery}
        onCreatePlaylist={noop}
        canCreatePlaylist={false}
        onCheckCreate={noop}
        onRescan={noop}
        onSources={noop}
      />
      <output aria-label="已提交搜索">{query}</output>
      <button type="button">其他操作</button>
    </>
  );
}

function begin(input: HTMLInputElement) {
  act(() => input.focus());
  fireEvent.compositionStart(input);
  fireEvent.input(input, { target: { value: "xin" }, isComposing: true });
  fireEvent.compositionEnd(input, { data: "新词", target: { value: "新词" } });
}

function settle() {
  act(() => vi.advanceTimersByTime(0));
}

afterEach(() => vi.useRealTimers());

it.each(["Escape", "清除搜索"])(
  "keeps the explicit %s clear after a composition has ended but not settled",
  (action) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    render(<Fixture />);
    const input = screen.getByRole<HTMLInputElement>("searchbox");
    const result = screen.getByRole("status", { name: "已提交搜索" });
    begin(input);
    expect(result).toHaveTextContent("原词");
    expect(input).toHaveValue("新词");
    if (action === "Escape") fireEvent.keyDown(input, { key: "Escape" });
    else fireEvent.click(screen.getByRole("button", { name: action }));
    expect(result).toBeEmptyDOMElement();
    settle();
    expect(result).toBeEmptyDOMElement();
    expect(input).toHaveValue("");
    fireEvent.input(input, { target: { value: "旧词" }, inputType: "insertFromComposition", isComposing: false });
    expect(result).toBeEmptyDOMElement();
    expect(input).toHaveValue("");
    fireEvent.input(input, { target: { value: "后来" } });
    expect(result).toHaveTextContent("后来");
  },
);

it.each(["before", "after", "blur"])("commits a completed composition with ordinary %s settlement", (order) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const changed = vi.fn();
  function Field() {
    const [value, setValue] = useState("原词");
    return (
      <SearchField
        className="fixture-search"
        value={value}
        onChange={(next) => {
          changed(next);
          setValue(next);
        }}
      />
    );
  }
  render(<Field />);
  const input = screen.getByRole<HTMLInputElement>("searchbox");
  act(() => input.focus());
  fireEvent.compositionStart(input);
  fireEvent.input(input, { target: { value: "xin" }, isComposing: true });
  if (order === "before") fireEvent.input(input, { target: { value: "新词" }, isComposing: true });
  fireEvent.compositionEnd(input, { data: "新词", target: { value: order === "after" ? "xin" : "新词" } });
  if (order === "after") fireEvent.input(input, { target: { value: "新词" }, isComposing: true });
  if (order === "blur") act(() => input.blur());
  settle();
  expect(changed.mock.calls).toEqual([["新词"]]);
  expect(input).toHaveValue("新词");
});

it("retires the old field's pending settlement when another controlled field changes the shared query", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const changed = vi.fn();
  function Fields() {
    const [value, setValue] = useState("原词");
    const update = (next: string) => {
      changed(next);
      setValue(next);
    };
    return (
      <>
        <SearchField className="fixture-search" value={value} onChange={update} />
        <SearchField className="fixture-search" value={value} onChange={update} />
      </>
    );
  }
  render(<Fields />);
  const [first, second] = screen.getAllByRole<HTMLInputElement>("searchbox");
  begin(first);
  fireEvent.input(second, { target: { value: "另外的词" } });
  fireEvent.input(first, { target: { value: "旧词" }, inputType: "insertFromComposition", isComposing: false });
  settle();
  expect(changed.mock.calls).toEqual([["另外的词"]]);
  expect(first).toHaveValue("另外的词");
  expect(second).toHaveValue("另外的词");
});

it("does not clear an Escape still owned by native composition", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  render(<Fixture />);
  const input = screen.getByRole<HTMLInputElement>("searchbox");
  const result = screen.getByRole("status", { name: "已提交搜索" });
  act(() => input.focus());
  fireEvent.compositionStart(input);
  fireEvent.input(input, { target: { value: "xin" }, isComposing: true });
  fireEvent.keyDown(input, { key: "Escape", isComposing: true });
  fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
  expect(input).toHaveValue("xin");
  expect(result).toHaveTextContent("原词");
  expect(input).toHaveFocus();
  fireEvent.compositionEnd(input, { data: "新词", target: { value: "新词" } });
  settle();
  expect(result).toHaveTextContent("新词");
});

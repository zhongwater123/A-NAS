import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { SegmentedRadio, Switch } from "./parts";

const options = [
  { id: "a", label: "Alpha" },
  { id: "b", label: "Beta" },
  { id: "c", label: "Gamma" },
];

function Fixture({ onChange }: { onChange: (value: string) => void }) {
  const [value, setValue] = useState("b");
  return (
    <SegmentedRadio
      label="Sample"
      options={options}
      value={value}
      onChange={(id) => {
        onChange(id);
        setValue(id);
      }}
    />
  );
}

describe("SegmentedRadio keyboard ownership", () => {
  it.each(["altKey", "ctrlKey", "metaKey", "shiftKey"])(
    "leaves %s arrow selection and browser default alone",
    (modifier) => {
      const onChange = vi.fn();
      render(<Fixture onChange={onChange} />);
      const beta = screen.getByRole("radio", { name: "Beta" });
      beta.focus();
      const ordinary = fireEvent.keyDown(beta, { key: "ArrowRight", [modifier]: true });
      expect(ordinary).toBe(true);
      expect(beta).toHaveFocus();
      expect(beta).toHaveAttribute("aria-checked", "true");
      expect(onChange).not.toHaveBeenCalled();
    },
  );

  it("keeps unmodified keyboard navigation, wrapping and roving focus", () => {
    const onChange = vi.fn();
    render(<Fixture onChange={onChange} />);
    const alpha = screen.getByRole("radio", { name: "Alpha" });
    const beta = screen.getByRole("radio", { name: "Beta" });
    const gamma = screen.getByRole("radio", { name: "Gamma" });
    beta.focus();
    expect(fireEvent.keyDown(beta, { key: "Home" })).toBe(false);
    expect(alpha).toHaveFocus();
    expect(alpha).toHaveAttribute("tabindex", "0");
    expect(fireEvent.keyDown(alpha, { key: "ArrowLeft" })).toBe(false);
    expect(gamma).toHaveFocus();
    expect(gamma).toHaveAttribute("aria-checked", "true");
    expect(fireEvent.keyDown(gamma, { key: "ArrowDown" })).toBe(false);
    expect(alpha).toHaveFocus();
    expect(fireEvent.keyDown(alpha, { key: "End" })).toBe(false);
    expect(gamma).toHaveFocus();
    expect(onChange.mock.calls).toEqual([["a"], ["c"], ["a"], ["c"]]);
    expect(beta).toHaveAttribute("tabindex", "-1");
  });

  it("keeps a disabled switch inert", () => {
    const onChange = vi.fn();
    render(<Switch checked={false} disabled label="Sample switch" onChange={onChange} />);
    const button = screen.getByRole("switch");
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onChange).not.toHaveBeenCalled();
  });
});

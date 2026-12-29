import { type InputHTMLAttributes, useState } from "react";

// CountInput types a small whole number between min and max. An emptied field
// stays empty, and value as it was, until a number is typed or the focus
// leaves: filled with the minimum at once, 1 and a typed 7 would make 17.
export function CountInput({
  value,
  min,
  max,
  onChange,
  ...input
}: Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "min" | "max" | "onChange"> & {
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  const [emptied, setEmptied] = useState(false);
  return (
    <input
      {...input}
      type="number"
      min={min}
      max={max}
      value={emptied ? "" : value}
      onBlur={() => setEmptied(false)}
      onChange={(event) => {
        const text = event.target.value;
        setEmptied(!text);
        const next = Math.round(Number(text));
        if (text && Number.isFinite(next)) onChange(Math.min(max, Math.max(min, next)));
      }}
    />
  );
}

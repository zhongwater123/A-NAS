import { RadioGroup } from "radix-ui";
import { type ReactNode, type Ref, useRef } from "react";

export function SegmentedChoice<T extends string>({
  label,
  options,
  value,
  onChange,
  className,
  activeClassName,
}: {
  label: string;
  options: { id: T; label: ReactNode; ref?: Ref<HTMLButtonElement> }[];
  value: T;
  onChange: (id: T) => void;
  className: string;
  activeClassName: string;
}) {
  // Radix moves focus asynchronously. A quick keyup can happen before
  // focus arrives, so select the focused choice even after the key was released.
  const navigating = useRef<EventTarget | null>(null);
  return (
    <RadioGroup.Root
      aria-label={label}
      className={className}
      value={value}
      onKeyDownCapture={(event) => {
        navigating.current =
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          (event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End")
            ? event.target
            : null;
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) navigating.current = null;
      }}
      onFocus={(event) => {
        const from = navigating.current;
        navigating.current = null;
        if (from && event.relatedTarget === from && event.target instanceof HTMLButtonElement) event.target.click();
      }}
      onValueChange={(next) => {
        navigating.current = null;
        const option = options.find(({ id }) => id === next);
        if (option) onChange(option.id);
      }}
    >
      {options.map((option) => (
        <RadioGroup.Item
          key={option.id}
          ref={option.ref}
          value={option.id}
          className={option.id === value ? activeClassName : ""}
        >
          {option.label}
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}

import { HardDrive, Minus, Plus, UsersRound } from "lucide-react";
import type { ReactNode, Ref } from "react";

import type { Space } from "../api.generated";
import { spaceLabel } from "../lib/spaces";
import workspaceStyles from "../ui/workspace.module.css";
import type { SnapshotOrigin } from "./api";
import styles from "./backup.module.css";

export function SpaceIcon({ space }: { space: Pick<Space, "kind"> }) {
  return (
    <span className={`${styles.bkSpaceIcon} ${styles[space.kind] ?? ""}`} aria-hidden="true">
      {space.kind === "shared" ? <UsersRound /> : <HardDrive />}
    </span>
  );
}

export function OriginBadge({ origin }: { origin: SnapshotOrigin }) {
  return (
    <span className={`${styles.bkBadge} ${workspaceStyles.bkBadge} ${styles[origin] ?? ""}`}>
      {origin === "scheduled" ? "定时" : "手动"}
    </span>
  );
}

// Native button radios keep keyboard focus and selection together.
export function SegmentedRadio({
  label,
  options,
  value,
  onChange,
  className = "",
}: {
  label: string;
  options: { id: string; label: ReactNode; ref?: Ref<HTMLButtonElement> }[];
  value: string;
  onChange: (id: string) => void;
  className?: string;
}) {
  return (
    <div
      className={`${styles.bkSegmented} ${workspaceStyles.bkSegmented} ${className}`}
      role="radiogroup"
      aria-label={label}
    >
      {options.map((option, index) => (
        <button
          key={option.id}
          ref={option.ref}
          type="button"
          role="radio"
          aria-checked={option.id === value}
          tabIndex={option.id === value ? 0 : -1}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            let next: number;
            switch (event.key) {
              case "ArrowLeft":
              case "ArrowUp":
                next = (index + options.length - 1) % options.length;
                break;
              case "ArrowRight":
              case "ArrowDown":
                next = (index + 1) % options.length;
                break;
              case "Home":
                next = 0;
                break;
              case "End":
                next = options.length - 1;
                break;
              default:
                return;
            }
            event.preventDefault();
            const buttons =
              event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button[role="radio"]');
            buttons?.[next]?.focus();
            onChange(options[next].id);
          }}
          className={option.id === value ? `${styles.active} ${workspaceStyles.active}` : ""}
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

// SpaceSwitcher picks the space a page works on.
export function SpaceSwitcher({
  spaces,
  value,
  onChange,
}: {
  spaces: Space[];
  value: string;
  onChange: (id: string) => void;
}) {
  if (spaces.length < 2) return null;
  return (
    <SegmentedRadio
      label="空间"
      options={spaces.map((space) => ({
        id: space.id,
        label: (
          <>
            {space.kind === "shared" ? <UsersRound /> : <HardDrive />}
            {spaceLabel(space)}
          </>
        ),
      }))}
      value={value}
      onChange={onChange}
    />
  );
}

export function Switch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`${styles.bkSwitch}${checked ? ` ${styles.on}` : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

// Stepper edits a small whole number with buttons or by typing.
export function Stepper({
  value,
  min,
  max,
  label,
  disabled,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  label: string;
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <div className={styles.bkStepper}>
      <button
        type="button"
        aria-label={`${label}减一`}
        disabled={disabled || value <= min}
        onClick={() => onChange(value - 1)}
      >
        <Minus />
      </button>
      <input
        type="number"
        min={min}
        max={max}
        value={value}
        disabled={disabled}
        aria-label={label}
        onChange={(event) => {
          const next = Math.round(Number(event.target.value));
          if (Number.isFinite(next)) onChange(Math.min(max, Math.max(min, next)));
        }}
      />
      <button
        type="button"
        aria-label={`${label}加一`}
        disabled={disabled || value >= max}
        onClick={() => onChange(value + 1)}
      >
        <Plus />
      </button>
    </div>
  );
}

import { HardDrive, Minus, Plus, UsersRound } from "lucide-react";
import type { ReactNode, Ref } from "react";

import type { Space } from "../api.generated";
import { spaceLabel } from "../lib/spaces";
import { SegmentedChoice } from "../ui/SegmentedChoice";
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
    <SegmentedChoice
      label={label}
      value={value}
      options={options}
      onChange={onChange}
      className={[styles.bkSegmented, workspaceStyles.bkSegmented, className].join(" ")}
      activeClassName={[styles.active, workspaceStyles.active].join(" ")}
    />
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
  invalidText,
  onInvalidText,
}: {
  value: number;
  min: number;
  max: number;
  label: string;
  disabled?: boolean;
  onChange: (value: number) => void;
  invalidText?: string;
  onInvalidText: (value: string | undefined) => void;
}) {
  const change = (next: number) => {
    onInvalidText(undefined);
    onChange(next);
  };
  return (
    <div className={styles.bkStepper}>
      <button
        type="button"
        aria-label={`${label}减一`}
        disabled={disabled || value <= min}
        onClick={() => change(value - 1)}
      >
        <Minus />
      </button>
      <input
        type="number"
        min={min}
        max={max}
        value={invalidText ?? value}
        disabled={disabled}
        aria-label={label}
        aria-invalid={invalidText !== undefined || undefined}
        onChange={(event) => {
          const text = event.target.value;
          const next = Number(text);
          if (text === "" || !Number.isInteger(next) || next < min || next > max) onInvalidText(text);
          else change(next);
        }}
      />
      <button
        type="button"
        aria-label={`${label}加一`}
        disabled={disabled || value >= max}
        onClick={() => change(value + 1)}
      >
        <Plus />
      </button>
    </div>
  );
}

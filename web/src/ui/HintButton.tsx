import { Tooltip } from "radix-ui";
import { type ReactNode, useState } from "react";

export function HintButton({
  children,
  hint,
  contentClassName,
}: {
  children: ReactNode;
  hint: string;
  contentClassName: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip.Provider delayDuration={0}>
      <Tooltip.Root open={open} onOpenChange={setOpen}>
        <Tooltip.Trigger
          onClick={(event) => {
            // A tap should reveal the explanation. Radix normally dismisses on click.
            event.preventDefault();
            setOpen(true);
          }}
        >
          {children}
        </Tooltip.Trigger>
        <Tooltip.Content className={contentClassName} align="end" sideOffset={4}>
          {hint}
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

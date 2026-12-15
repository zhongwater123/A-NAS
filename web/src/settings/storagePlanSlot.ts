import { useEffect, useState } from "react";

import type { StoragePlanStore } from "./storagePlan";

// StoragePlanSlot is where the desktop keeps the settings window's storage
// plan. The device lists only plans that ran, so closing the window must lose
// neither one that has not nor the answer to an execution under way. The window
// fills the slot when it first opens: what the plan's flow needs is no part of
// what every visit downloads.
export interface StoragePlanSlot {
  store?: StoragePlanStore;
}

// useStoragePlanSlot belongs to the desktop, and ends the plan's reads with it.
export function useStoragePlanSlot(): StoragePlanSlot {
  const [slot] = useState<StoragePlanSlot>(() => ({}));
  useEffect(
    () => () => {
      slot.store?.end();
      slot.store = undefined;
    },
    [slot],
  );
  return slot;
}

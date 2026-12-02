// The film page's shared state (useCutStore): the timeline, the player, the
// inspector and the assistant never call one another; they read and write
// this. Each reads only the fields it names, so the playhead, which moves
// every frame, redraws only what shows it. The page's mode is the shell's
// alone to write, from the project's state.
import { createContext, type ReactNode, useCallback, useContext, useState, useSyncExternalStore } from "react";

import { errorText } from "../../api/errorMessages";
import type { CutMode } from "../lib/pages";
import { messages } from "../ui/messages";
import { useToast } from "../ui/Toast";

export interface CutState {
  selectedSlot: number | null; // the shot track and the assistant's candidates write; the inspector and player read
  activePart: number; // the parts' overview writes; the shot track reads
  playhead: number; // seconds into the film; the player writes, the tracks read
  busy: boolean; // a change to the work (an edit, starting an export) is being made: one at a time
  mode: CutMode; // from the project's state; the shell writes it
  sample: boolean; // the sample every member has: it plays, and nothing changes it
  waitingSlots: number[]; // slots waiting for a video from this computer (M7-4)
}

export interface CutStore {
  get: () => CutState;
  set: (change: Partial<CutState>) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createCutStore(initial: Partial<CutState> = {}): CutStore {
  let state: CutState = {
    selectedSlot: null,
    activePart: 1,
    playhead: 0,
    busy: false,
    mode: "generating",
    sample: false,
    waitingSlots: [],
    ...initial,
  };
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set: (change) => {
      const keys = Object.keys(change) as (keyof CutState)[];
      if (keys.every((key) => Object.is(state[key], change[key]))) return;
      state = { ...state, ...change };
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// refusal is what the member is told when a change to the work is held back
// (while one is being made, whenever the film is not there to edit, and
// always for the sample), or undefined when it may go ahead.
export const refusal = (state: CutState): string | undefined =>
  state.busy
    ? messages.busy
    : state.sample
      ? messages.sampleReadOnly
      : state.mode === "ready"
        ? undefined
        : state.mode === "exporting"
          ? messages.readOnly
          : messages.notMade;

// readOnly is whether changes to the work are held back.
export const readOnly = (state: CutState) => refusal(state) !== undefined;

// useLocked runs one change to the work under the page's lock: refused, with
// a toast, while readOnly holds; locked while it runs; a failure is told by
// a toast after failed has had its say. It answers whether the change was made.
export function useLocked() {
  const store = useCutStore();
  const toast = useToast();
  return useCallback(
    async (change: () => Promise<void>, failed?: (error: unknown) => Promise<void>): Promise<boolean> => {
      const refused = refusal(store.get());
      if (refused) {
        toast(refused);
        return false;
      }
      store.set({ busy: true });
      try {
        await change();
        return true;
      } catch (error) {
        await failed?.(error);
        toast(errorText(error, "videocut"));
        return false;
      } finally {
        store.set({ busy: false });
      }
    },
    [store, toast],
  );
}

const StoreContext = createContext<CutStore | null>(null);

export function CutProvider({ store, children }: { store?: CutStore; children: ReactNode }) {
  const [own] = useState(() => store ?? createCutStore());
  return <StoreContext.Provider value={own}>{children}</StoreContext.Provider>;
}

export function useCutStore(): CutStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error("useCutStore is for the film page, under CutProvider");
  return store;
}

/** One field, or a value made of the state, redrawn only when it changes. */
export function useCut<T>(pick: (state: CutState) => T): T {
  const store = useCutStore();
  return useSyncExternalStore(store.subscribe, () => pick(store.get()));
}

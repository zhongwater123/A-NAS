// The film page's shared state (useCutStore): the timeline, the player, the
// inspector and the assistant never call one another; they read and write
// this. Each reads only the fields it names, so the playhead, which moves
// every frame, redraws only what shows it. The page's mode is the shell's
// alone to write, from the project's state.
import { createContext, type ReactNode, useCallback, useContext, useState, useSyncExternalStore } from "react";

import type { AssistantReply, Candidates } from "../../api/client";
import type { CutMode } from "../../lib/pages";
import { requestKey } from "../../model/requestKey";
import { type Failure, failureOf, type Refusal, useAnnounce } from "../shell/announce";

// The inspector's two tabs once the film is made (M8-1): 助手 and 分镜.
export type InspectorTab = "assistant" | "shot";

// One line of the conversation with the assistant (M8): what the member sent
// (slot is the shot asked about: the selected one, or the one under the
// playhead when it was sent), and what came back: a reply, or why
// none came (failed: timed out, the search out of reach, or failed otherwise;
// the View says it). It is the page's, not the
// assistant panel's, so turning to 分镜 and back loses nothing, and it goes
// when the member leaves the page. A reply keeps the member's 赞 or 踩 as
// the server took it (M8-7); a 踩 is sent only with its reasons (提交).
// While the last line is the member's, its reply is awaited: one at a time.
export type ChatEntry =
  | { from: "member"; text: string; slot?: number }
  | { from: "assistant"; reply: AssistantReply; rating?: "up" | "down" }
  | { from: "assistant"; failed: ChatFailure };

/** Why the assistant's reply did not come (M8-1, #952 P2-2). */
export type ChatFailure = "timeout" | "searchUnavailable" | "failed";

/** Whether the assistant's reply to the last sentence is still awaited. */
export const awaitingReply = (state: CutState) => state.chat.at(-1)?.from === "member";

export interface Trial {
  slot: number;
  candidate?: Candidates["items"][number];
  assetId: string;
  from: number;
  duration: number;
  sourceDuration: number;
  autoplay: boolean;
}
export interface CutState {
  trial?: Trial;
  trialPosition?: number;
  audioFailed?: boolean;
  downloadName?: string;
  loadedTrial?: Trial;
  selectedSlot: number | null; // the shot track writes, through select (on the 精修 page, useSelection); the inspector, the player and the assistant read
  inspectorTab: InspectorTab; // the tabs write it, and select; 分镜 shows only while a shot is selected
  activePart: number; // the parts' overview writes; the shot track reads
  playhead: number; // seconds into the film; the player writes, the tracks read
  placed: boolean; // a click on a card put the playhead where it landed: the selection's follow leaves it there once
  dragging: boolean; // the member drags the playhead; the shot track writes, the player pauses when it starts
  busy: boolean; // a change to the work (an edit, starting an export) is being made: one at a time
  mode: CutMode; // from the project's state; the shell writes it
  sample: boolean; // the sample every member has: it plays, and nothing changes it
  waitingSlots: number[]; // slots waiting for a video from this computer (M7-4)
  chat: ChatEntry[]; // the conversation with the assistant, oldest first (useAssistant writes it)
  opening: string; // a random id per opening of the page (requestKey), its assistant conversation's (the contract's VideoCutAssistantConversationId, #887 12e)
  history: History; // what this opening of the page may undo and redo (useEditor writes it)
  reloads: number; // how many times 刷新 was asked for (useRefresh writes); the player loads its pictures anew on each
}

// Only remember which shot to follow. The server owns the undo and redo
// stacks; opening an existing film initially trusts its canUndo/canRedo.
// A revision conflict invalidates this opening until the next local edit.
type Move = { from: number; to: number } | undefined;
export interface History {
  undo: Move[];
  redo: Move[];
  revision?: number;
}

export const noHistory: History = { undo: [], redo: [], revision: -1 };

export interface CutStore {
  get: () => CutState;
  set: (change: Partial<CutState>) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createCutStore(initial: Partial<CutState> = {}): CutStore {
  let state: CutState = {
    selectedSlot: null,
    inspectorTab: "assistant",
    activePart: 1,
    playhead: 0,
    placed: false,
    dragging: false,
    busy: false,
    mode: "generating",
    sample: false,
    waitingSlots: [],
    chat: [],
    opening: requestKey(),
    history: { undo: [], redo: [] },
    reloads: 0,
    ...initial,
  };
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set: (change) => {
      const keys = Object.keys(change) as (keyof CutState)[];
      if (keys.every((key) => Object.is(state[key], change[key]))) return;
      state = { ...state, ...change };
      if (!state.trial) state.loadedTrial = undefined;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// select is the change a click on a shot card makes (M6-2): selecting a shot
// turns the inspector to 分镜, and taking the selection away (the same card
// again, the track's blank, Esc, the assistant's ×) leaves it on 助手. A tab
// alone writes only inspectorTab, so the selection stays while 助手 shows.
export const select = (slot: number | null): Partial<CutState> =>
  slot === null ? { selectedSlot: null, inspectorTab: "assistant" } : { selectedSlot: slot, inspectorTab: "shot" };

// refusal is why a change to the work is held back (while one is being
// made, whenever the film is not there to edit, and always for the sample),
// or undefined when it may go ahead.
export const refusal = (state: CutState): Refusal | undefined =>
  state.busy
    ? "busy"
    : state.sample
      ? "sample"
      : state.mode === "ready"
        ? undefined
        : state.mode === "exporting"
          ? "readOnly"
          : "notMade";

// readOnly is whether changes to the work are held back.
export const readOnly = (state: CutState) => refusal(state) !== undefined;

// useLocked runs one change to the work under the page's lock: refused,
// and said so, while readOnly holds; locked while it runs; a failure is said
// after failed has had its say (an edit the server refused, in the server's
// words: ui/errors.ts). It answers whether the change was made.
export function useLocked() {
  const store = useCutStore();
  const announce = useAnnounce();
  return useCallback(
    async (change: () => Promise<void>, failed?: (failure: Failure) => Promise<void>): Promise<boolean> => {
      const refused = refusal(store.get());
      if (refused) {
        announce({ kind: "refused", reason: refused });
        return false;
      }
      store.set({ busy: true });
      try {
        await change();
        return true;
      } catch (error) {
        const failure = failureOf(error);
        await failed?.(failure);
        announce({ kind: "failed", failure });
        return false;
      } finally {
        store.set({ busy: false });
      }
    },
    [store, announce],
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

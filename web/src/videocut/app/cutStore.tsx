// The film page's shared state (useCutStore): the timeline, the player, the
// inspector and the assistant never call one another; they read and write
// this. Each reads only the fields it names, so the playhead, which moves
// every frame, redraws only what shows it. The page's mode is the shell's
// alone to write, from the project's state.
import { createContext, type ReactNode, useCallback, useContext, useState, useSyncExternalStore } from "react";

import { APIError } from "../../api/client";
import { errorText } from "../../api/errorMessages";
import { requestKey } from "../../api/requestKey";
import type { AssistantReply, Candidates } from "../api/client";
import type { CutMode } from "../lib/pages";
import { forMember } from "../lib/words";
import { messages } from "../ui/messages";
import { useToast } from "../ui/Toast";

// The inspector's two tabs once the film is made (M8-1): 助手 and 分镜.
export type InspectorTab = "assistant" | "shot";

// One line of the conversation with the assistant (M8): what the member sent
// (slot is the shot asked about: the selected one, or the one under the
// playhead when it was sent), and what came back: a reply, or why
// none came (failed, the sentence to show). It is the page's, not the
// assistant panel's, so turning to 分镜 and back loses nothing, and it goes
// when the member leaves the page. A reply keeps the member's 赞 or 踩 as
// the server took it (M8-7); a 踩 is sent only with its reasons (提交).
// While the last line is the member's, its reply is awaited: one at a time.
export type ChatEntry =
  | { from: "member"; text: string; slot?: number }
  | { from: "assistant"; reply: AssistantReply; rating?: "up" | "down" }
  | { from: "assistant"; failed: string };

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
  selectedSlot: number | null; // the shot track writes, through select; the inspector, the player and the assistant read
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

// History is whether this opening of the page has a step to undo, and one
// to redo (M6-5): the server's canUndo and canRedo are only upper bounds, as
// it cannot tell one opening or tab from another. An edit gives a step to
// undo and none to redo; an undo the opposite; a redo as an edit. A refresh
// or a conflict clears both, and another project, or the page opened again,
// starts with none (the store is the page's). Each holds only on the
// revision it was written on: a timeline read again at another revision
// (changed elsewhere, read after the network came back) holds another's
// step, which this opening must not undo.
export interface History {
  moved?: { from: number; to: number };
  undo: boolean;
  redo: boolean;
  revision?: number; // the timeline's revision when written
}

export const noHistory: History = { undo: false, redo: false };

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
    history: noHistory,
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

// failureText is what a change that failed says: an edit the server refused
// (edit_refused, 422) in the server's words, as the contract has it, such as
// 这段素材已经在成片里了 (M7-4, #952 P2-4); anything else as errors are.
const failureText = (error: unknown) =>
  (error instanceof APIError && error.code === "edit_refused" && forMember(error.message)) ||
  errorText(error, "videocut");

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
        toast(failureText(error));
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

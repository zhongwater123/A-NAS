import { useCallback, useState, useSyncExternalStore } from "react";

import { requestKey } from "./api";
import { useFamily } from "./context";

// Drafts holds what was typed on the boards and not sent yet. A board
// unmounts when another one, or another baby's channel, takes its place,
// which a desktop notice may ask for in the middle of a sentence; its text is
// there again when the board is. The window keeps one, so closing the window
// gives the drafts up.
export class Drafts {
  private readonly values = new Map<string, unknown>();
  private readonly listeners = new Set<() => void>();

  get = (name: string): unknown => this.values.get(name);
  set(name: string, value: unknown) {
    this.values.set(name, value);
    for (const listener of this.listeners) listener();
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
}

// useDraft is state kept in the window's drafts under a name. Setting it also
// works after the board is gone, as when what was sent arrives only then.
export function useDraft<T>(name: string, empty: () => T): [T, (change: (current: T) => T) => void] {
  const { drafts } = useFamily();
  const [initial] = useState(empty);
  const read = () => (drafts.get(name) as T | undefined) ?? initial;
  const draft = useSyncExternalStore(drafts.subscribe, read);
  const change = useCallback(
    (next: (current: T) => T) => drafts.set(name, next((drafts.get(name) as T | undefined) ?? initial)),
    [drafts, name, initial],
  );
  return [draft, change];
}

// TextDraft is a text to send, with its request key. The server answers a
// repeated key with what it saved first, whatever the text is now: sending
// the same draft again, as after coming back to a board that was still
// sending, saves it once, and changing the text makes a new draft.
export interface TextDraft {
  text: string;
  key: string;
}
export const textDraft = (text = ""): TextDraft => ({ text, key: requestKey() });

export const useTextDraft = (name: string) => useDraft(name, textDraft);

export const commentDraft = (recordId: string) => `comment/${recordId}`;
// commentBegun says whether a comment on a record is waiting to be sent.
export const commentBegun = (drafts: Drafts, recordId: string) =>
  Boolean((drafts.get(commentDraft(recordId)) as TextDraft | undefined)?.text);

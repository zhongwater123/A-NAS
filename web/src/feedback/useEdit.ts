import { useEffect, useRef, useState } from "react";

import type { FeedbackComment, FeedbackItem } from "./api";
import { type Draft, emptyDraft, releaseDraft } from "./draft";

// After the server refused a save because someone else saved first: the
// latest revision is being read, could not be read, or is now the base and
// shown to the writer, who may save over it.
export type Conflict = "checking" | "unverified" | "reviewed";

// useEdit is one edit of a saved item or comment: its draft, the saved images
// it drops and the revision it would replace. Nothing but a conflict check
// moves that revision, so its version, its text in the notice and its images
// always belong together. readLatest answers null when the item or comment is
// gone, and undefined when that could not be read.
export function useEdit<T extends FeedbackItem | FeedbackComment>(
  saved: T,
  readLatest: () => Promise<T | null | undefined>,
) {
  const [base, setBase] = useState(saved);
  const [draft, setDraft] = useState(emptyDraft);
  const [detached, setDetached] = useState<string[]>([]);
  const [conflict, setConflict] = useState<Conflict>();
  const latestDraft = useRef(draft);
  // Counts edits started and left: an answer to an earlier one is dropped.
  const run = useRef(0);
  useEffect(
    () => () => {
      run.current += 1;
      releaseDraft(latestDraft.current);
    },
    [],
  );

  const change = (next: Draft) => {
    latestDraft.current = next;
    setDraft(next);
  };
  const begin = (next: Draft) => {
    run.current += 1;
    releaseDraft(latestDraft.current);
    change(next);
    setConflict(undefined);
  };

  return {
    base,
    draft,
    change,
    conflict,
    // Saving waits for the revision it would replace.
    blocked: conflict === "checking" || conflict === "unverified",
    images: base.images.filter((image) => !detached.includes(image.id)),
    detach: (id: string) => setDetached((ids) => [...ids, id]),
    start: () => {
      begin({ text: saved.text, added: [] });
      setBase(saved);
      setDetached([]);
    },
    leave: () => begin(emptyDraft),
    // Answers whether the edit of this moment is still the one on screen.
    track: () => {
      const started = run.current;
      return () => run.current === started;
    },
    check: async () => {
      const started = run.current;
      setConflict("checking");
      const latest = await readLatest();
      // What is gone leaves the page with the list that was just read.
      if (run.current !== started || latest === null) return;
      if (latest && latest.version > base.version) {
        setBase(latest);
        setConflict("reviewed");
      } else {
        // A failed read, or the refused version again, proves nothing.
        setConflict("unverified");
      }
    },
  };
}

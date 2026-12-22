import { useCallback, useEffect, useRef, useState } from "react";

import { watchSession } from "../api/client";
import { useDialogs, type useToasts } from "../ui/feedback";

type Dialogs = ReturnType<typeof useDialogs>;
type ConfirmOptions = Parameters<Dialogs["confirm"]>[0];
type PromptOptions = Parameters<Dialogs["prompt"]>[0];
type Current = () => boolean;

// Kit is what the window's parts use to talk to the member: toasts at the
// bottom of the window and its dialogs.
export interface Kit {
  toast: ReturnType<typeof useToasts>["toast"];
  confirm: (options: ConfirmOptions, current?: Current) => Promise<boolean>;
  prompt: (options: PromptOptions, current?: Current) => Promise<string | undefined>;
  current: Current;
}

interface Question {
  current: Current;
  run: () => Promise<void>;
  cancel: () => void;
}

// Separate page uploads can finish their version checks together. Keep
// their questions in arrival order instead of replacing the open question.
// A new question starts only after React committed the previous dialog's
// removal (also giving prompts their own initial field value and focus).
export function useWorkspaceDialogs(current: Current) {
  const { confirm: ask, prompt: input, dialog, open } = useDialogs();
  const waiting = useRef<Question[]>([]);
  const active = useRef<Question>(undefined);
  const [revision, setRevision] = useState(0);
  useEffect(
    () => () => {
      active.current?.cancel();
      active.current = undefined;
      for (const question of waiting.current.splice(0)) question.cancel();
    },
    [],
  );
  const enqueue = useCallback(
    <T>(run: () => Promise<T>, canceled: T, owns: Current = () => true) =>
      new Promise<T>((resolve) => {
        const sameSession = watchSession();
        const valid = () => current() && sameSession() && owns();
        if (!valid()) {
          resolve(canceled);
          return;
        }
        waiting.current.push({
          current: valid,
          run: async () => {
            try {
              const result = await run();
              resolve(valid() ? result : canceled);
            } catch {
              resolve(canceled);
            }
          },
          cancel: () => resolve(canceled),
        });
        setRevision((value) => value + 1);
      }),
    [current],
  );
  useEffect(() => {
    if (open || active.current || !current()) return;
    let question = waiting.current.shift();
    while (question && !question.current()) {
      question.cancel();
      question = waiting.current.shift();
    }
    if (!question) return;
    active.current = question;
    const started = question;
    void started.run().then(() => {
      if (active.current !== started) return;
      active.current = undefined;
      if (current()) setRevision((value) => value + 1);
    });
  }, [open, revision, current]);
  const confirm = useCallback(
    (options: ConfirmOptions, owns?: Current) => enqueue(() => ask(options), false, owns),
    [ask, enqueue],
  );
  const prompt = useCallback(
    (options: PromptOptions, owns?: Current) => enqueue(() => input(options), undefined, owns),
    [input, enqueue],
  );
  return { confirm, prompt, dialog };
}

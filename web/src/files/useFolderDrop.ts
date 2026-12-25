import { useLayoutEffect, useRef, useState } from "react";

import { watchSession } from "../api/client";
import type { PickedFile } from "../lib/pickedFiles";
import type { UploadTarget } from "../transfers/store";
import { type FolderDropScan, scanFolderDrop } from "./droppedFiles";

interface Attempt {
  scope: string;
  target: UploadTarget;
  destination: string;
  abort: AbortController;
  signedIn: () => boolean;
}

type Drop = { kind: "reading"; attempt: Attempt } | { kind: "review"; attempt: Attempt; scan: FolderDropScan };

export function useFolderDrop(
  scope: string | undefined,
  target: UploadTarget | undefined,
  destination: string,
  enqueue: (files: PickedFile[], target: UploadTarget) => void,
  onReadError: () => void,
) {
  const attemptRef = useRef<Attempt>(undefined);
  const [view, setView] = useState<{ scope: string | undefined; drop?: Drop }>({ scope });
  if (view.scope !== scope) setView({ scope });
  const drop = view.scope === scope ? view.drop : undefined;
  useLayoutEffect(
    () => () => {
      const active = attemptRef.current;
      if (active && active.scope === scope) {
        attemptRef.current = undefined;
        active.abort.abort();
      }
    },
    [scope],
  );

  const cancel = (expected?: Attempt) => {
    const current = attemptRef.current;
    if (!current || (expected && current !== expected)) return;
    attemptRef.current = undefined;
    current.abort.abort();
    setView({ scope });
  };
  const stillHere = (attempt: Attempt) => {
    if (attemptRef.current !== attempt || attempt.scope !== scope || attempt.abort.signal.aborted) return false;
    if (attempt.signedIn()) return true;
    cancel(attempt);
    return false;
  };
  const take = (attempt: Attempt) => {
    if (!stillHere(attempt)) return false;
    // Consume before enqueueing or opening a system picker, even for two
    // activations of the same old control in one event turn.
    cancel(attempt);
    return true;
  };
  const readDrop = (transfer: DataTransfer) => {
    if (!scope || !target) return;
    cancel();
    const attempt = { scope, target, destination, abort: new AbortController(), signedIn: watchSession() };
    attemptRef.current = attempt;
    setView({ scope, drop: { kind: "reading", attempt } });
    const report = (scan: FolderDropScan) => {
      if (!stillHere(attempt)) return;
      if (scan.issues.length) {
        setView({ scope, drop: { kind: "review", attempt, scan } });
      } else if (take(attempt) && scan.files.length) enqueue(scan.files, attempt.target);
    };
    void scanFolderDrop(transfer, attempt.abort.signal, () => stillHere(attempt)).then(report, () => {
      if (take(attempt)) onReadError();
    });
  };

  return {
    drop,
    readDrop,
    cancel: () => {
      if (drop) cancel(drop.attempt);
    },
    reset: () => cancel(),
    confirm: () => {
      if (drop?.kind === "review" && drop.scan.files.length && take(drop.attempt))
        enqueue(drop.scan.files, drop.attempt.target);
    },
    chooseInstead: (openPicker: () => void) => {
      if (drop?.kind === "review" && take(drop.attempt)) openPicker();
    },
  };
}

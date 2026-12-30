import { useLayoutEffect, useRef, useState } from "react";

import { APIError, watchSession } from "../api/client";
import { requestKey } from "../api/requestKey";

const maxUnconfirmed = 16;

function refusedBeforeAcceptance(error: unknown) {
  // passWriteGate throws its own refusal before fetch. The share handlers'
  // exact invalid-request and busy responses also precede creating a share or job.
  return (
    error instanceof APIError &&
    ((error.status === 403 && error.code === "not_allowed_for_vnas") ||
      (error.status === 400 && error.code === "invalid_share_request") ||
      (error.status === 429 && error.code === "share_busy"))
  );
}

function makeAttemptSender() {
  const keys = new Map<string, string>();
  let lastRefused: { signature: string; key: string } | undefined;

  return async <Result>(signature: string, write: (requestId: string) => Promise<Result>) => {
    const previous = keys.get(signature);
    if (previous === undefined && keys.size >= maxUnconfirmed) return { submitted: false } as const;
    const key = previous ?? (lastRefused?.signature === signature ? lastRefused.key : requestKey());
    keys.set(signature, key);
    lastRefused = undefined;
    try {
      return { submitted: true, data: await write(key) } as const;
    } catch (error) {
      // A definite refusal of this retry cannot settle an earlier uncertain
      // request. Release only a fresh reservation, keeping exact immediate
      // retry behavior for a known refusal, without evicting any older key.
      if (previous === undefined && refusedBeforeAcceptance(error)) {
        keys.delete(signature);
        lastRefused = { signature, key };
      }
      throw error;
    }
  };
}

export function useDialogAttempts() {
  const [send] = useState(makeAttemptSender);
  const mounted = useRef(false);
  const pending = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function begin() {
    if (!mounted.current || pending.current) return undefined;
    pending.current = true;
    const sameSession = watchSession();
    // The account-keyed dialog owns the keys, but a reply from a superseded
    // session must not close it or report an error. A same-member explicit
    // retry after renewal may still need its original key.
    return {
      send,
      current: () => mounted.current && sameSession(),
      finish: () => {
        pending.current = false;
        return mounted.current;
      },
    };
  }
  return begin;
}

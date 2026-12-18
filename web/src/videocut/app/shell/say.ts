// What the pages' commands share: an operation that answers with the
// project, and a request fired and forgotten whose refusal is said.
import { useMutation } from "@tanstack/react-query";
import { useCallback } from "react";

import type { Project } from "../../api/client";
import { failureOf, useAnnounce } from "./announce";
import { useSetWork } from "./works";

// useWorkMutation is an operation that answers with the project: the
// answer goes into the cache, so the shell moves on without the next read.
// scope, when given, runs the mutations that share it one after another.
export function useWorkMutation<T = void>(call: (input: T) => Promise<Project>, scope?: { id: string }) {
  const setWork = useSetWork();
  return useMutation({ mutationFn: call, onSuccess: setWork, scope });
}

/**
 * say runs a request the page fires and forgets: a refusal is said here (the
 * announcement failed, in api/errorMessages.ts's words), never thrown at the
 * page, which hears undefined for it. The same function while the page is.
 */
export function useSay() {
  const announce = useAnnounce();
  return useCallback(
    <T>(run: Promise<T>): Promise<T | undefined> =>
      run.catch((error: unknown) => {
        announce({ kind: "failed", failure: failureOf(error) });
        return undefined;
      }),
    [announce],
  );
}

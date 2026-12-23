import { QueryClient, useIsMutating, useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { transferStore } from "../transfers/store";

// The Files window's preparation is distinct from the browser transfer: a
// received ticket still goes through the existing transfer center handoff.
export function useDownloadPreparation(userID: string) {
  const [client] = useState(() => new QueryClient());
  const mutationKey = ["files", userID, "prepare-download"];
  const { mutateAsync } = useMutation(
    {
      mutationKey,
      mutationFn: (entryIDs: string[]) => transferStore.download(entryIDs),
      networkMode: "always",
      retry: false,
      gcTime: 30_000,
    },
    client,
  );
  const filters = { mutationKey, exact: true, status: "pending" } as const;
  const preparing = useIsMutating(filters, client);
  const prepare = (entryIDs: string[]) => {
    if (
      !entryIDs.length ||
      client.getMutationCache().find({
        ...filters,
        predicate: (mutation) => {
          // Only this mutation writes under the preparation key. Compare the
          // ordered selection: the first entry also names a multi-item ZIP.
          const requested = mutation.state.variables as string[];
          return entryIDs.length === requested.length && entryIDs.every((id, index) => id === requested[index]);
        },
      })
    ) {
      return;
    }
    return mutateAsync(entryIDs);
  };
  return { prepare, preparing };
}

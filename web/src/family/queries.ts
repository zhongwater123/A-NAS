import { type Query, type QueryCache, QueryClient, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { type FamilyCatalog, type FamilyOverview, getCatalog, getFamily } from "./api";

// The family window's queries (TanStack Query, #271). The window and each
// message wall hold a client of their own, so nothing read outlives what
// shows it. They read when the member asks, not when the page comes back into
// view; a read that fails says so and waits for 重试. A browser that calls
// itself offline may still reach the NAS on the LAN, so it is asked anyway.
export const familyQueryClient = (queryCache?: QueryCache) =>
  new QueryClient({
    queryCache,
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        networkMode: "always",
      },
      mutations: { retry: false, networkMode: "always" },
    },
  });

const waitingPollMs = 10_000;

interface FamilyWindow {
  overview: FamilyOverview;
  catalog: FamilyCatalog;
}

/**
 * What the family window shows: the family as the account sees it, and the
 * catalog. The window opens once both are read; reading again keeps the
 * catalog, which only a new release changes.
 */
export function useFamilyWindow(userId: string) {
  const [queries] = useState(familyQueryClient);
  const queryKey = ["family", "window", userId] as const;
  return useQuery(
    {
      queryKey,
      // Someone waiting to join sees a guardian's answer without reopening the window.
      refetchInterval: (query: Query<FamilyWindow>) =>
        query.state.data?.overview.me.status === "pending" ? waitingPollMs : false,
      queryFn: async ({ signal }): Promise<FamilyWindow> => {
        const [overview, catalog] = await Promise.all([
          getFamily(signal),
          queries.getQueryData<FamilyWindow>(queryKey)?.catalog ?? getCatalog(signal),
        ]);
        return { overview, catalog };
      },
    },
    queries,
  );
}

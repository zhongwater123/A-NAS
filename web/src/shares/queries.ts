import { QueryClient } from "@tanstack/react-query";

// The share window's queries (TanStack Query, #271). SharesProvider holds the
// client, one per account, so the next account starts with none of them.
// Queries poll only while the window shows, so the page coming back into view
// needs no refetch of its own.
export const sharesQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });

export const sharesListKey = ["shares", "list"] as const;
export const unreadKey = ["shares", "unread"] as const;
export const threadKey = (shareId: string, recipientId: string) => ["shares", "thread", shareId, recipientId] as const;

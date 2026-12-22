import { QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

// useLocalQueryClient is a query client of the calling reader's own, so no
// reading outlives what shows it: no retries, nothing kept after unmount. A
// browser that calls itself offline may still reach the NAS on the LAN or on
// localhost, so it is asked anyway.
export function useLocalQueryClient(): QueryClient {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, networkMode: "always" } } }),
  );
  // Without a QueryClientProvider nothing else mounts the client.
  useEffect(() => {
    client.mount();
    return () => client.unmount();
  }, [client]);
  return client;
}

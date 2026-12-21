import { QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

// useLocalQueryClient is a query client of the calling reader's own, so no
// reading outlives what shows it: no retries, nothing kept after unmount.
export function useLocalQueryClient(): QueryClient {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }));
  // Without a QueryClientProvider nothing mounts the client, and an unmounted
  // client does not hear the network come back.
  useEffect(() => {
    client.mount();
    return () => client.unmount();
  }, [client]);
  return client;
}

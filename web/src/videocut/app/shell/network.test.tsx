import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";

import { APIError } from "../../../api/client";
import { keys } from "../../model/works";
import { useNetwork, useOffline } from "./network";

// useOffline (PRD A.2 网络中断): the browser offline, or two reads in a row
// failing at the network, of the project or of its timeline.
describe("useOffline", () => {
  function setUp() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useOffline("w"), { wrapper });
    const read = (key: readonly unknown[], answer: () => unknown) =>
      act(async () => {
        await client.fetchQuery({ queryKey: key, queryFn: async () => answer(), staleTime: 0 }).catch(() => undefined);
      });
    return { result, read };
  }
  const network = () => {
    throw new APIError(0, "network_error");
  };

  it("says the network is down after two reads in a row fail at it, and up after one comes back", async () => {
    const { result, read } = setUp();
    await read(keys.work("w"), network);
    expect(result.current).toBe(false);
    await read(keys.work("w"), network);
    expect(result.current).toBe(true);
    await read(keys.work("w"), () => ({ id: "w" }));
    expect(result.current).toBe(false);
  });

  it("is in doubt from the first read that fails at the network, before it is down", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useNetwork("w"), { wrapper });
    const read = (answer: () => unknown) =>
      act(async () => {
        await client
          .fetchQuery({ queryKey: keys.work("w"), queryFn: async () => answer(), staleTime: 0 })
          .catch(() => undefined);
      });
    expect(result.current).toEqual({ offline: false, doubtful: false });
    await read(network);
    expect(result.current).toEqual({ offline: false, doubtful: true });
    await read(network);
    expect(result.current).toEqual({ offline: true, doubtful: true });
    await read(() => ({ id: "w" }));
    expect(result.current).toEqual({ offline: false, doubtful: false });
  });

  it("counts the timeline's reads too, and not a failure the server answered", async () => {
    const { result, read } = setUp();
    await read(keys.timeline("w"), network);
    await read(keys.timeline("w"), () => {
      throw new APIError(500, "internal");
    });
    await read(keys.timeline("w"), network);
    expect(result.current).toBe(false);
    await read(keys.timeline("w"), network);
    expect(result.current).toBe(true);
  });
});

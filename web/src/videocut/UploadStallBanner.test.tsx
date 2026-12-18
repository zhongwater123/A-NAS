// The banner for an upload that does not move: it says why while the stall
// lasts, and goes when the upload moves again or another project opens.
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { type UploadStall } from "./app/shell";
import { UploadStallBanner } from "./UploadStallBanner";
import { messages } from "./ui/messages";
import { VenusProviders } from "./VenusProviders";

const stalls = vi.hoisted(() => ({
  now: new Map<string, UploadStall | undefined>(),
  listeners: new Set<() => void>(),
}));

vi.mock("./app/shell/uploads", async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    stalls.listeners.add(listener);
    return () => stalls.listeners.delete(listener);
  };
  return {
    ...(await original<typeof import("./app/shell/uploads")>()),
    useUploadStall: (workId: string) => useSyncExternalStore(subscribe, () => stalls.now.get(workId)),
  };
});

function stall(workId: string, value: UploadStall | undefined) {
  act(() => {
    stalls.now.set(workId, value);
    for (const listener of stalls.listeners) listener();
  });
}

const Window = ({ workId }: { workId: string }) => (
  <VenusProviders>
    <UploadStallBanner workId={workId} />
  </VenusProviders>
);

describe("UploadStallBanner", () => {
  beforeEach(() => stalls.now.clear());

  it("says why the upload waits, and goes when it moves", () => {
    render(<Window workId="a" />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    stall("a", { held: "space" });
    expect(screen.getByRole("status")).toHaveTextContent(messages.uploadHeld.space);

    stall("a", { failure: { message: "连接被重置" } });
    expect(screen.getByRole("status")).toHaveTextContent(messages.uploadRetrying("连接被重置"));

    stall("a", undefined);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("goes when another project opens", () => {
    stalls.now.set("a", { held: "offline" });
    const { rerender } = render(<Window workId="a" />);
    expect(screen.getByRole("status")).toHaveTextContent(messages.uploadHeld.offline);

    rerender(<Window workId="b" />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});

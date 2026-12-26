import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { container, containerSnapshot } from "../test/handlers/docker";
import type { ContainerImage } from "./api";
import { ImagePage } from "./ImageList";

it("retains image relationships and order across snapshot refreshes", () => {
  const images: ContainerImage[] = Array.from({ length: 240 }, (_, i) => ({
    id: `sha256:inventory-${i}`,
    tags: [`inventory-${i}:latest`],
    createdAt: "2026-10-01T00:00:00Z",
    sizeBytes: 1024,
  }));
  let reads = 0;
  const snapshot = () =>
    containerSnapshot({
      images,
      containers: Array.from({ length: 1200 }, (_, i) => {
        const item = container(`worker-${i}`, {
          imageId: "",
          image: i < 12 ? `docker.io/library/inventory-${i}` : `unmatched-${i}`,
        });
        const image = item.image;
        return {
          ...item,
          get image() {
            reads++;
            return image;
          },
        };
      }),
    });
  const onOpen = vi.fn();
  const view = (query = "") => (
    <ImagePage snapshot={snapshot()} query={query} refreshing={false} onRefresh={async () => {}} onOpen={onOpen} />
  );
  const mounted = render(view());
  const repeated = [];
  for (let i = 0; i < 5; i++) {
    reads = 0;
    mounted.rerender(view());
    repeated.push(reads);
  }
  expect(repeated).toEqual([2400, 2400, 2400, 2400, 2400]);
  const rows = screen.getAllByRole("row");
  expect(rows).toHaveLength(241);
  const row = screen.getByRole("row", { name: "inventory-0:latest" });
  fireEvent.click(within(row).getByRole("button", { name: "worker-0" }));
  expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ name: "worker-0" }));
  expect(screen.getByText("240 个 · 228 个未被容器使用")).toBeTruthy();
  mounted.rerender(view("inventory-0"));
  expect(screen.getAllByRole("row")).toHaveLength(2);
});

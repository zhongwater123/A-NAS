import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";

import { nightly, owner, serve } from "../test/backupCenter";
import { BackupCenter } from "./BackupCenter";
import { formatDay } from "./format";

it("counts snapshots within the fourteen local calendar days, including midnight boundaries", async () => {
  const today = new Date();
  const day = (offset: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset);
  const snapshots = [
    day(1).getTime(),
    today.getTime(),
    day(0).getTime(),
    day(-1).getTime() - 1,
    day(-13).getTime(),
    day(-13).getTime() - 1,
  ].map((at, index) => ({
    ...nightly,
    id: `snapshot:sample-${index}`,
    name: `Sample ${index}`,
    createdAt: new Date(at).toISOString(),
  }));
  serve({ snapshots });
  render(<BackupCenter userId={owner} isAdmin />);
  const strip = await screen.findByRole("img", { name: "最近 14 天有 3 天拍了快照" });
  expect(strip.children).toHaveLength(14);
  expect(strip.children[0]).toHaveAttribute("title", `${formatDay(day(-13))}：1 份快照`);
  expect(strip.children[11]).toHaveAttribute("title", `${formatDay(day(-2))}：1 份快照`);
  expect(strip.children[12]).toHaveAttribute("title", `${formatDay(day(-1))}：没有快照`);
  expect(strip.children[13]).toHaveAttribute("title", `${formatDay(day(0))}：2 份快照`);
  expect(strip.children[13]).toHaveStyle({ height: "100%" });
  expect(strip.children[0]).toHaveStyle({ height: "65%" });
  expect(within(strip.parentElement!).getByText("共 6 份快照")).toBeInTheDocument();
});

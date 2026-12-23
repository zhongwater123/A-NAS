import { describe, expect, it } from "vitest";

import { pool } from "./pool";

describe("pool", () => {
  it("never runs more than its limit, even as a new task comes when one ends", async () => {
    const run = pool(2);
    let running = 0;
    let most = 0;
    const task = async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
    };
    const first = [run(task), run(task), run(task)];
    await first[0];
    // A task asked for just as one ended must wait for the one waiting before it.
    await Promise.all([...first, run(task), run(task)]);
    expect(most).toBe(2);
  });
});

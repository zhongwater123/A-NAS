import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import type { Share } from "./api";
import { isUnread } from "./format";

// The server counts unread shares by the same rule as a list row marks them;
// its test (internal/shares/unread_test.go) reads the same cases.
const sample = JSON.parse(readFileSync("../internal/shares/testdata/unread.json", "utf8")) as {
  cases: { name: string; userId: string; unread: boolean; share: Share }[];
};

it("marks the shares the server counts as unread", () => {
  expect(sample.cases.length).toBeGreaterThan(0);
  for (const item of sample.cases) expect(isUnread(item.share, item.userId), item.name).toBe(item.unread);
});

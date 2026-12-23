import { expect, it } from "vitest";

import { advance } from "./generationProgress";

it("only moves the estimate forward, slows for a longer report and waits below 100", () => {
  const eta = { seconds: 100, halted: false, slow: false };
  const start = advance(undefined, eta, 0);
  const half = advance(start, eta, 50_000);
  expect(half.percent).toBe(50);
  expect(half.left).toBe(50);
  const later = { ...eta, seconds: 200 };
  const slower = advance(half, later, 50_000);
  expect(slower.percent).toBe(50);
  expect(advance(slower, later, 150_000).percent).toBe(75);
  expect(advance(slower, later, 300_000)).toMatchObject({ percent: 99, left: 0 });
});

it("holds an interrupted estimate, prefers reported progress and does not go backwards", () => {
  const eta = { seconds: 100, halted: false, slow: false };
  const before = advance(advance(undefined, eta, 0), eta, 40_000);
  const stopped = advance(before, { ...eta, halted: true }, 50_000);
  expect(stopped).toMatchObject({ percent: 40, left: undefined });
  expect(advance(stopped, { ...eta, slow: true }, 150_000).percent).toBe(40);
  const lower = advance(stopped, { ...eta, actual: 20 }, 150_000);
  expect(lower.percent).toBe(40);
  const expired = advance(lower, { ...eta, actual: 60, slow: true }, 180_000);
  expect(expired).toMatchObject({ percent: 60, left: undefined });
  expect(advance(expired, { ...eta, actual: 61, seconds: undefined }, 185_000).percent).toBe(61);
});
it("expires an old ETA even with measured progress; uploading reaches 100 only by bytes", () => {
  const report = { seconds: 10, actual: 42, halted: false, slow: false };
  const start = advance(undefined, report, 0);
  expect(advance(start, report, 11_000)).toMatchObject({ percent: 42, left: 0 });
  expect(advance(start, { ...report, actual: 100, uploading: true }, 11_000).percent).toBe(100);
  expect(advance(start, { ...report, actual: 100 }, 11_000).percent).toBe(99);
});

import { expect, it } from "vitest";

import { RateMeter } from "./meter";

it("measures the last three seconds, and after a pause only the last one", () => {
  const meter = new RateMeter(3000);
  expect(meter.rate(0)).toBe(0);
  for (let second = 0; second <= 4; second += 1) meter.add(second * 1000, second * 6);
  // Nothing more arrives: the speed falls and reaches zero within the window.
  expect([4000, 5000, 7000].map((now) => meter.rate(now))).toEqual([6, 4, 0]);
  meter.add(60_000, 44);
  expect(meter.rate(60_000)).toBe(20);
});

it("does not spike in its first instants", () => {
  const meter = new RateMeter(3000);
  meter.add(0, 0);
  meter.add(10, 1_000_000);
  expect(meter.rate(10)).toBe(1_000_000);
});

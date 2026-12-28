import { expect, it } from "vitest";

import { describeRetention, noTiers, suggestedTiers } from "./format";

it.each([
  { frequency: "hourly", counts: { hourly: 96, daily: 1 }, span: "96 小时", total: 97 },
  { frequency: "daily", counts: { daily: 28, weekly: 1 }, span: "28 天", total: 29 },
  { frequency: "weekly", counts: { weekly: 12, monthly: 1 }, span: "12 周", total: 13 },
  { frequency: "daily", counts: { daily: 30, monthly: 1 }, span: "1 个月", total: 31 },
  { frequency: "daily", counts: { daily: 31, monthly: 1 }, span: "31 天", total: 32 },
  { frequency: "hourly", counts: { hourly: 24, daily: 1 }, span: "1 天", total: 25 },
  { frequency: "daily", counts: { daily: 14, weekly: 2 }, span: "2 周", total: 16 },
] as const)(
  "describes the longest estimate as $span and counts all $total slots",
  ({ frequency, counts, span, total }) => {
    const text = describeRetention({ frequency, keep: 14, retention: "tiered", tiers: { ...noTiers, ...counts } });
    expect(text).toBe(`越近越密，最远可回到约 ${span}前，最多 ${total} 份`);
  },
);

it("keeps the default hourly estimate and the fixed-count wording", () => {
  const settings = { frequency: "hourly", keep: 24, tiers: suggestedTiers("hourly") } as const;
  expect(describeRetention({ ...settings, retention: "tiered" })).toBe("越近越密，最远可回到约 12 个月前，最多 58 份");
  expect(describeRetention({ ...settings, retention: "count" })).toBe("可回到最近 24 小时内的任一份");
});

it("shows an empty estimate if no tier applies to the frequency", () => {
  const settings = { frequency: "weekly", keep: 8, retention: "tiered" } as const;
  expect(describeRetention({ ...settings, tiers: noTiers })).toBe("没有保留任何定时快照");
  expect(describeRetention({ ...settings, tiers: { ...noTiers, daily: 14 } })).toBe("没有保留任何定时快照");
});

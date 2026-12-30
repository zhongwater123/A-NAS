import { expect, it } from "vitest";

import { assess, bandShort, bandText, monthRange } from "./format";

const curve = [
  { ageMonths: 0, values: [10, 20] },
  { ageMonths: 2, values: [20, 40] },
];

// The server places a measurement the same way: between two rows of the table.
it.each([
  { age: 0, value: 10, short: "P3—P97", text: "在 P3—P97 之间" },
  { age: 1, value: 14.9, short: "< P3", text: "低于 P3" },
  { age: 1, value: 15, short: "P3—P97", text: "在 P3—P97 之间" },
  { age: 2, value: 40, short: "> P97", text: "高于 P97" },
  { age: 2.1, value: 30, short: "", text: "超出标准的年龄范围" },
])("places $value at $age months: $text", ({ age, value, short, text }) => {
  const band = assess(curve, ["P3", "P97"], age, value) ?? {};
  expect(bandShort(band)).toBe(short);
  expect(bandText(band.lower, band.upper)).toBe(text);
});

it("counts a month of life from the birthday's day to the day before the next", () => {
  expect(monthRange("2026-03-15", 7)).toEqual(["10月15日", "11月14日"]);
});

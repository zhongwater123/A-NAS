import { describe, expect, it } from "vitest";

import { formatYuan, parseYuan, yuanText } from "./money";

describe("renminbi amounts", () => {
  it("shows fen as yuan with Intl", () => {
    expect(formatYuan(12850)).toBe("¥128.50");
    expect(formatYuan(128000050)).toBe("¥1,280,000.50");
    expect(formatYuan(0)).toBe("¥0.00");
  });
  it("reads what people type in yuan as whole fen", () => {
    expect(parseYuan("128")).toBe(12800);
    expect(parseYuan("128.5")).toBe(12850);
    expect(parseYuan(" ¥1,280.05 ")).toBe(128005);
    expect(parseYuan("0.1")).toBe(10);
    expect(parseYuan("1.")).toBe(100);
    expect(parseYuan("1.234")).toBeUndefined();
    expect(parseYuan("-3")).toBeUndefined();
    expect(parseYuan("一百")).toBeUndefined();
    expect(parseYuan("")).toBeUndefined();
  });
  it("takes a comma only between groups of three digits", () => {
    expect(parseYuan("1,280")).toBe(128000);
    expect(parseYuan("12,345,678.9")).toBe(1234567890);
    expect(parseYuan("1，280")).toBe(128000);
    // A comma anywhere else is a mistake, not a separator to drop: 12,5 is not 125.
    for (const text of ["12,5", "1,2,3", "1280,", ",128", "1,2800", "12，5"])
      expect(parseYuan(text), text).toBeUndefined();
  });
  it("reads full-width digits and signs as typed with a Chinese input method", () => {
    expect(parseYuan("１２．５")).toBe(1250);
    expect(parseYuan("￥１，２８０")).toBe(128000);
  });
  it("writes fen back the way people type them", () => {
    expect(yuanText(12850)).toBe("128.50");
    expect(yuanText(300)).toBe("3");
    expect(yuanText(5)).toBe("0.05");
  });
});

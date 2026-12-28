import { expect, it } from "vitest";

import { orderFeedback } from "./order";

const pending = (createdAt: string) => ({ createdAt, resolved: false });

it("orders open feedback by instant across offsets and calendar days", () => {
  const earlier = pending("2032-01-02T01:00:00+08:00");
  const later = pending("2032-01-01T22:00:00Z");
  expect(orderFeedback(Object.freeze([earlier, later]), "open")).toEqual([later, earlier]);
});

it("compares fractions of different lengths down to the nanosecond", () => {
  const a = pending("2032-01-01T22:00:00.1Z");
  const b = pending("2032-01-01T22:00:00.100000001Z");
  const c = pending("2032-01-01T22:00:00.12Z");
  expect(orderFeedback([a, b, c], "open")).toEqual([c, b, a]);
});

it("pads shorter fractions within a millisecond and accepts lower-case time markers", () => {
  const later = pending("2032-01-01t22:00:00.1234z");
  const earlier = pending("2032-01-01T23:00:00.123399999+01:00");
  expect(orderFeedback([earlier, later], "open")).toEqual([later, earlier]);
});

it("keeps the input order for equal instants with different offsets and precision", () => {
  const a = pending("2032-01-02T06:00:00.100000000+08:00");
  const b = pending("2032-01-01T22:00:00.1Z");
  expect(orderFeedback([a, b], "all")).toEqual([a, b]);
  expect(orderFeedback([b, a], "all")).toEqual([b, a]);
});

it("keeps invalid timestamps in input order after the dated items in each group", () => {
  const earlier = pending("2032-01-01T01:00:00Z");
  const later = pending("2032-01-01T02:00:00Z");
  const invalid = pending("invalid");
  const invalidFraction = pending("invalid.123");
  const handled = { ...earlier, resolved: true };
  const undated = { ...later, resolved: true, resolvedAt: "unknown" };
  const items = [earlier, invalid, later, invalidFraction, undated, handled];
  expect(orderFeedback(items, "all")).toEqual([later, earlier, invalid, invalidFraction, handled, undated]);
});

it("does not turn misplaced or repeated fractional seconds into valid timestamps", () => {
  const misplaced = pending("2032-01-01T00:00:00Z.123");
  const repeated = pending("2032-01-01T00:00:00.123.456Z");
  const valid = pending("2031-12-31T23:59:59Z");
  expect(orderFeedback([misplaced, repeated, valid], "open")).toEqual([valid, misplaced, repeated]);
});

it("uses the right timestamp for each tab, including lingering items and missing resolution dates", () => {
  const handled = { createdAt: "2032-01-01T01:00:00Z", resolved: true, resolvedAt: "2032-01-01T04:00:00Z" };
  const fallback = { createdAt: "2032-01-01T03:00:00Z", resolved: true };
  const reopened = { createdAt: "2032-01-01T02:00:00Z", resolved: false, resolvedAt: "2032-01-01T05:00:00Z" };
  const items = [fallback, reopened, handled];
  expect(orderFeedback(items, "open")).toEqual([fallback, reopened, handled]);
  expect(orderFeedback(items, "resolved")).toEqual([handled, fallback, reopened]);
  expect(orderFeedback(items, "all")).toEqual([reopened, handled, fallback]);
});

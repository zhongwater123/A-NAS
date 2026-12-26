import { expect, it } from "vitest";

import type { ContainerSummary } from "./api";
import { formatUsageSummary, totals } from "./model";

function item(
  name: string,
  state: ContainerSummary["state"] = "running",
  usage?: ContainerSummary["usage"],
): ContainerSummary {
  return {
    id: name,
    name,
    image: "example:1",
    state,
    status: "",
    createdAt: "2026-01-01T00:00:00Z",
    ports: [],
    usage,
  };
}

function usage(cpuPercent: number, memoryBytes: number): NonNullable<ContainerSummary["usage"]> {
  return { cpuPercent, memoryBytes, memoryLimitBytes: 1024 * 1024 };
}

it("distinguishes missing samples from samples that really measure zero", () => {
  expect(totals([item("missing")])).toMatchObject({ running: 1, sampledRunning: 0, cpuPercent: 0, memoryBytes: 0 });
  expect(totals([item("zero", "running", usage(0, 0))])).toMatchObject({
    running: 1,
    sampledRunning: 1,
    cpuPercent: 0,
    memoryBytes: 0,
  });
});

it("tracks only strict running samples without changing existing counts or sums", () => {
  expect(
    totals([
      item("observed", "running", usage(25, 1024)),
      item("missing"),
      item("paused", "paused"),
      item("restarting", "restarting"),
      item("stopped", "exited"),
    ]),
  ).toMatchObject({ total: 5, running: 2, sampledRunning: 1, cpuPercent: 25, memoryBytes: 1024 });
});

it("reports an absent running sample as unknown, not numeric zero", () => {
  expect(formatUsageSummary(totals([item("a"), item("b")]))).toEqual({
    cpu: "—",
    memory: "—",
    coverage: "暂无采样",
  });
});

it("labels partial sums with observed running coverage, including genuine zero", () => {
  expect(formatUsageSummary(totals([item("a", "running", usage(25, 1024)), item("b")]))).toEqual({
    cpu: "25.0%",
    memory: "1.0 KiB",
    coverage: "已采样 1/2（部分）",
  });
  expect(formatUsageSummary(totals([item("a", "running", usage(0, 0)), item("b")]))).toEqual({
    cpu: "0.0%",
    memory: "0 B",
    coverage: "已采样 1/2（部分）",
  });
});

it("preserves complete measurements and genuine no-running zeros", () => {
  expect(formatUsageSummary(totals([item("a", "running", usage(0, 0))]))).toEqual({
    cpu: "0.0%",
    memory: "0 B",
    coverage: undefined,
  });
  expect(
    formatUsageSummary(totals([item("a", "running", usage(10, 1024)), item("b", "running", usage(15, 1024))])),
  ).toEqual({
    cpu: "25.0%",
    memory: "2.0 KiB",
    coverage: undefined,
  });
  expect(
    formatUsageSummary(totals([item("paused", "paused"), item("restarting", "restarting"), item("stopped", "exited")])),
  ).toEqual({
    cpu: "0.0%",
    memory: "0 B",
    coverage: undefined,
  });
});

it("does not change the existing aggregate of provided non-running samples", () => {
  const measured = item("exited", "exited", usage(3, 100));
  expect(totals([measured])).toMatchObject({ running: 0, sampledRunning: 0, cpuPercent: 3, memoryBytes: 100 });
  expect(formatUsageSummary(totals([measured]))).toEqual({
    cpu: "3.0%",
    memory: "100 B",
    coverage: undefined,
  });
});

it("recomputes coverage as the sample set recovers or the displayed subset changes", () => {
  const a = item("a", "running", usage(5, 512));
  const b = item("b");
  const recovered = item("b", "running", usage(10, 512));
  expect(formatUsageSummary(totals([a, b])).coverage).toBe("已采样 1/2（部分）");
  expect(formatUsageSummary(totals([a, recovered]))).toEqual({
    cpu: "15.0%",
    memory: "1.0 KiB",
    coverage: undefined,
  });
  expect(formatUsageSummary(totals([a])).coverage).toBeUndefined();
  expect(formatUsageSummary(totals([b])).coverage).toBe("暂无采样");
});

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Metric } from "./TaskManagerSection";

type Samples = Array<number | null>;

function chart(values: Samples, other?: Samples, times = values.map((_, index) => index * 2000)) {
  render(
    <Metric
      title="示例"
      value="甲"
      values={values}
      times={times}
      secondary={other && { label: "乙", value: "乙", values: other }}
    />,
  );
  const graph = screen.getByRole("img", { name: /示例，最近/ });
  const paths = Array.from(graph.querySelectorAll("path"));
  const [, , primary, secondary] = paths;
  const markers = paths.slice(other ? 4 : 3);
  const latest = Array.from(graph.querySelectorAll("circle"));
  return { primary, secondary, markers, latest };
}

describe("Metric trends", () => {
  it("batches a full window of isolated samples into one historical marker path per series", () => {
    const samples = Array.from({ length: 60 }, (_, index) => index);
    const { markers, latest } = chart(
      samples,
      samples.map((point) => point + 1),
      samples.map((index) => index * 4000),
    );
    expect(latest).toHaveLength(2);
    expect(markers).toHaveLength(2);
    for (const path of markers) {
      expect(path.getAttribute("d")?.match(/M[\d.]+,[\d.]+h0/g)).toHaveLength(59);
      expect(path.getAttribute("d")).not.toContain("M600.00,");
      expect(path).toHaveAttribute("stroke-linecap", "round");
      expect(path).toHaveAttribute("stroke-width", "4");
      expect(path).toHaveAttribute("stroke", "currentColor");
    }
  });

  it("marks every isolated sample in both series, including zero, without bridging missing values", () => {
    const { primary, secondary, markers, latest } = chart([0, null, 4], [7, null, 9]);
    for (const path of [primary, secondary]) {
      const line = path.getAttribute("d");
      expect(line?.match(/M/g)).toHaveLength(2);
      expect(line).not.toContain("L");
    }
    expect(markers.map((path) => path.getAttribute("d"))).toEqual(["M579.66,100.00h0", "M579.66,26.89h0"]);
    expect(latest.map((dot) => Number(dot.getAttribute("cx")))).toEqual([600, 600]);
    expect(latest.map((dot) => Number(dot.getAttribute("cy")))).toEqual([58.22, 6]);
    expect(markers[1]).toHaveAttribute("opacity", "0.5");
    expect(latest[1]).toHaveAttribute("opacity", "0.5");
  });

  it("marks isolated points across a long pause but keeps a three-second interval connected", () => {
    const { primary, secondary, markers, latest } = chart([2, 3, 4], [4, 3, 2], [0, 3001, 6001]);
    for (const path of [primary, secondary]) {
      const line = path.getAttribute("d");
      expect(line?.match(/M/g)).toHaveLength(2);
      expect(line?.match(/L/g)).toHaveLength(1);
    }
    expect(markers.map((path) => path.getAttribute("d"))).toEqual(["M579.66,53.00h0", "M579.66,6.00h0"]);
    expect(latest).toHaveLength(2);
  });

  it("keeps a lone earlier sample visible when the latest sample is missing", () => {
    const { markers, latest } = chart([null, 0, null]);
    expect(markers[0]).toHaveAttribute("d", "M589.83,100.00h0");
    expect(latest).toHaveLength(0);
    expect(screen.getByText("等待更多有效采样")).toBeInTheDocument();
  });

  it("counts a secondary trend even when the primary has no readings", () => {
    const { markers, latest } = chart([null, null, null], [1, null, 2]);
    expect(screen.getByText("最近 3 次采样")).toBeInTheDocument();
    expect(markers).toHaveLength(1);
    expect(latest).toHaveLength(1);
  });

  it("does not add one reading from each series to make a trend", () => {
    chart([3, null], [null, 4]);
    expect(screen.getByText("等待更多有效采样")).toBeInTheDocument();
  });

  it("excludes non-finite values from coordinates, scaling and counts", () => {
    const { primary, secondary, latest } = chart([NaN, 3], [Infinity, null]);
    expect(screen.getByText("等待更多有效采样")).toBeInTheDocument();
    expect(primary.getAttribute("d")).toBe("M600.00,6.00");
    expect(secondary.getAttribute("d")).toBe("");
    expect(latest).toHaveLength(1);
    expect(Number(latest[0].getAttribute("cy"))).toBe(6);
  });

  it("only uses the last sixty samples for the dynamic range and count", () => {
    const { latest } = chart([1000, ...Array(59).fill(null), 2]);
    expect(latest).toHaveLength(1);
    expect(Number(latest[0].getAttribute("cy"))).toBe(6);
    expect(screen.getByText("等待更多有效采样")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "示例，最近 60 个采样的趋势" })).toBeInTheDocument();
  });
});

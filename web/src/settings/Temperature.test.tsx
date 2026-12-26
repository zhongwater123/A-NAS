import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { TemperatureGauge } from "./Temperature";

it.each([
  [12, 20, "12 °C", "0%"],
  [80, 80, "80 °C", "70.58823529411765%"],
  [90, 90, "90 °C，偏高", "82.35294117647058%"],
  [111, 105, "111 °C，偏高", "100%"],
])(
  "keeps reading %i in the meter range while preserving its exact displayed reading",
  (celsius, meterValue, valueText, width) => {
    render(<TemperatureGauge temperature={{ celsius, hotCelsius: 90 }} label="示例" />);
    const meter = screen.getByRole("meter", { name: "示例温度" });
    expect(meter.getAttribute("aria-valuemin")).toBe("20");
    expect(meter.getAttribute("aria-valuemax")).toBe("105");
    expect(meter.getAttribute("aria-valuetext")).toBe(valueText);
    expect(meter.querySelector("strong")?.textContent).toBe(`${celsius}°C`);
    expect(Number.parseFloat(meter.querySelector("i")!.style.width)).toBeCloseTo(Number.parseFloat(width));
    expect(meter.getAttribute("aria-valuenow")).toBe(String(meterValue));
  },
);

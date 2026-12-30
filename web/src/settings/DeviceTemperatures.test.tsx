import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import type { HostState } from "../desktop/api";
import { healthyState } from "../test/fixtures";
import { DeviceTemperatures } from "./DeviceTemperatures";
import { temperatureLevel } from "./Temperature";

// open shows the healthy device, with its sensors and its only disk as a test
// changes them.
function open(
  thermal: Partial<NonNullable<HostState["system"]["thermal"]>> = {},
  disk: Partial<HostState["disks"][number]> = {},
) {
  const { system, disks } = healthyState;
  const changed = { ...system, thermal: { ...system.thermal!, ...thermal } };
  render(<DeviceTemperatures snapshot={{ ...healthyState, system: changed, disks: [{ ...disks[0], ...disk }] }} />);
}

const row = (title: string) =>
  screen.getByText(title, { selector: "strong" }).closest("div[class]")!.parentElement!.textContent;

it("lists the CPU, the GPU, every disk and every fan with its reading", () => {
  open();
  expect(screen.getByRole("meter", { name: "处理器温度" })).toHaveAttribute("aria-valuenow", "48");
  expect(row("核显")).toContain("与处理器相同");
  expect(row("A-NAS Fake HDD")).toContain("未使用 · 机械硬盘");
  expect(screen.getByRole("meter", { name: "A-NAS Fake HDD温度" })).toHaveAttribute("aria-valuetext", "31 °C");
  expect(row("风扇 1")).toContain("1,912RPM");
  expect(screen.queryByText("偏高")).toBeNull();
});

it("says when a fan that turned has stopped", () => {
  open({
    fans: [
      { id: "fan:1", number: 1, rpm: 0, stopped: true },
      { id: "fan:2", number: 2, label: "CPU_FAN", rpm: 1450, stopped: false },
    ],
  });
  expect(screen.getByText("1 个风扇停转")).toBeVisible();
  expect(row("风扇 1")).toContain("已停转");
  expect(row("风扇 1")).toContain("风扇停了，请检查风扇和接线");
  expect(row("CPU_FAN")).toContain("1,450RPM");
});

it("marks what runs hot, with the limit the system health uses", () => {
  open({ cpu: { celsius: 92, hotCelsius: 90 } }, { temperatureCelsius: 57 });
  expect(screen.getByText("2 项偏高")).toBeVisible();
  expect(row("处理器")).toContain("温度偏高，请检查散热器和风扇");
  expect(screen.getByRole("meter", { name: "处理器温度" })).toHaveAttribute("aria-valuetext", "92 °C，偏高");
  expect(row("A-NAS Fake HDD")).toContain("偏高");
});

it("says why a reading is missing instead of showing zero", () => {
  const gpu = { id: "gpu:discrete", name: "GPU 1 (10de:2204)", integrated: false };
  open({ cpu: undefined, gpus: [gpu], fans: [] }, { temperatureCelsius: undefined, temperatureHotCelsius: undefined });
  expect(row("处理器")).toContain("未检测到温度传感器");
  expect(row(gpu.name)).toContain("驱动不提供温度");
  expect(row("A-NAS Fake HDD")).toContain("暂无读数");
  expect(screen.queryByRole("meter")).toBeNull();
});

it("turns warm within 10 °C of the limit and hot at it", () => {
  expect(temperatureLevel({ celsius: 79, hotCelsius: 90 })).toBe("normal");
  expect(temperatureLevel({ celsius: 80, hotCelsius: 90 })).toBe("warm");
  expect(temperatureLevel({ celsius: 90, hotCelsius: 90 })).toBe("hot");
});

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, expect, it } from "vitest";

import { setSession } from "../api/client";
import type { PhoneHotspotStatus } from "../api.generated";
import { session } from "../test/fixtures";
import { http, server } from "../test/server";
import { NetworkSection } from "./NetworkSection";

beforeEach(() => setSession(session()));
afterEach(() => setSession());

const path = "/api/v1/network/phone-hotspot";
const connection = {
  ssid: "A-NAS-3EB129",
  password: "preview-hotspot-only",
  url: "https://hotspot.example.test:8443/",
};
const saved = "设置已保存，下次开启热点时生效。";

// open shows a hotspot in status, which turning it on or off replaces, and
// returns the settings the page sent.
function open(status: PhoneHotspotStatus) {
  const sent: unknown[] = [];
  server.use(
    http.get(path, () => HttpResponse.json(status)),
    http.put(path, async ({ request }) => {
      status = (await request.json()).enabled ? { state: "on", connection } : { state: "off" };
      return HttpResponse.json(status);
    }),
    http.put(`${path}/settings`, async ({ request }) => {
      const { ssid = "", password, portal = false } = await request.json();
      sent.push({ ssid, password, portal });
      const settings = { ssid, passwordConfigured: password !== "", portal };
      status = { ...status, settings };
      return HttpResponse.json(settings);
    }),
  );
  render(<NetworkSection />);
  return sent;
}
const press = async (name: string) => userEvent.click(await screen.findByRole("button", { name }));

it("turns the phone hotspot on and off, and shows its password when asked", async () => {
  open({ state: "off" });
  const toggle = screen.getByRole("switch", { name: "手机直连热点" });
  expect(await screen.findByText("已关闭")).toBeVisible();
  expect(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  expect(await screen.findByText(connection.url)).toBeVisible();
  expect(toggle).toBeChecked();
  expect(screen.queryByText(connection.password)).toBeNull();
  await press("显示密码");
  expect(screen.getByText(connection.password)).toBeVisible();
  await waitFor(() => expect(toggle).toBeEnabled());
  await userEvent.click(toggle);
  expect(await screen.findByText("已关闭")).toBeVisible();
  expect(screen.queryByText(connection.password)).toBeNull();
  expect(screen.queryByText(connection.url)).toBeNull();
});

it("saves settings for the next start while the connected phone and current credentials stay", async () => {
  const sent = open({
    state: "on",
    connection,
    settings: { ssid: "", passwordConfigured: false, portal: false },
    devices: [{ name: "示例手机", ip: "192.168.173.20", mac: "02:00:00:00:00:01" }],
  });
  expect(await screen.findByText("示例手机")).toBeVisible();
  await press("编辑热点设置");
  await userEvent.type(screen.getByLabelText("Wi-Fi 名称"), "访客网络");
  await userEvent.click(screen.getByRole("checkbox", { name: "每次开启时生成随机密码" }));
  await userEvent.type(screen.getByLabelText("Wi-Fi 密码"), "fixture-password");
  await userEvent.click(screen.getByRole("checkbox", { name: "连接时提示打开 WebOS" }));
  await press("保存");
  expect(await screen.findByText(saved)).toBeVisible();
  expect(sent).toEqual([{ ssid: "访客网络", password: "fixture-password", portal: true }]);
  expect(screen.getByText(connection.ssid)).toBeVisible();
  expect(screen.getByText("示例手机")).toBeVisible();
});

it("keeps a saved password when only the Wi-Fi name is edited", async () => {
  const sent = open({ state: "off", settings: { ssid: "Old name", passwordConfigured: true, portal: false } });
  await press("编辑热点设置");
  await userEvent.clear(screen.getByLabelText("Wi-Fi 名称"));
  await userEvent.type(screen.getByLabelText("Wi-Fi 名称"), "New name");
  await press("保存");
  expect(await screen.findByText(saved)).toBeVisible();
  expect(sent).toEqual([{ ssid: "New name", password: undefined, portal: false }]);
});

it("lets an administrator replace settings that cannot be read", async () => {
  const sent = open({ state: "failed", reason: "invalid_settings", settingsInvalid: true });
  expect(await screen.findByText("启动或运行失败")).toBeVisible();
  expect(screen.getByText("请检查已保存的热点设置和热点域名。")).toBeVisible();
  await press("编辑热点设置");
  expect(screen.getByText("保存会替换无法读取的设置，下次开启热点时生效。")).toBeVisible();
  await userEvent.type(screen.getByLabelText("Wi-Fi 名称"), "Recovered");
  await press("保存");
  expect(await screen.findByText(saved)).toBeVisible();
  expect(sent).toEqual([{ ssid: "Recovered", password: "", portal: false }]);
  expect(screen.queryByText("无法读取已保存的设置。可以重新填写并保存。")).toBeNull();
});

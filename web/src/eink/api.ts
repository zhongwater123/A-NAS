// E-ink screens (docs/specs/eink-screens.md, ADR 0041): administrators pair,
// rename and remove them and see what each last reported; the screens
// themselves never call from a browser.
import { call, client } from "../api/client";
import type { DeviceToken } from "../api.generated";

export type { DeviceState, DeviceToken } from "../api.generated";

export const listScreens = async (signal?: AbortSignal): Promise<DeviceToken[]> =>
  (await call(client.GET("/api/v1/device-tokens", { signal }))).items;

export const pairScreen = (name: string, pollSeconds: number): Promise<{ deviceToken: DeviceToken; token: string }> =>
  call(client.POST("/api/v1/device-tokens", { body: { name, pollSeconds } }));

export const renameScreen = async (tokenId: string, name: string): Promise<DeviceToken> =>
  (
    await call(
      client.PATCH("/api/v1/device-tokens/{tokenId}", {
        params: { path: { tokenId } },
        body: { name },
      }),
    )
  ).deviceToken;

export const removeScreen = (tokenId: string): Promise<void> =>
  call(client.DELETE("/api/v1/device-tokens/{tokenId}", { params: { path: { tokenId } } }));

// A screen asks again by the time it was told, plus this grace; later than
// that it is overdue (该来没来).
export const overdueAfterMs = 10 * 60 * 1000;

// lowBattery is the charge at or below which settings ask to charge it.
export const lowBattery = 10;

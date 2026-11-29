// 墨水屏: the paired screens an administrator manages, kept in memory.
import type { DeviceToken } from "../../api.generated";
import { apiError, http } from "../server";

export function deviceToken(name: string, fields: Partial<DeviceToken> = {}): DeviceToken {
  return { id: `device_${name}`, name, pollSeconds: 900, createdAt: "2026-11-20T09:00:00Z", ...fields };
}

export function einkHandlers(initial: DeviceToken[] = []) {
  const screens = [...initial];
  const handlers = [
    http.get("/api/v1/device-tokens", ({ response }) => response(200).json({ items: screens })),
    http.post("/api/v1/device-tokens", async ({ request, response }) => {
      const { name, pollSeconds } = await request.json();
      const screen = deviceToken(name, { pollSeconds });
      screens.push(screen);
      return response(201).json({ deviceToken: screen, token: "TOKENTOKENTOKENTOKENTOKENTOKENTOKENTOKENTOKEN" });
    }),
    http.patch("/api/v1/device-tokens/{tokenId}", async ({ params, request, response }) => {
      const { name } = await request.json();
      const screen = screens.find((item) => item.id === params.tokenId);
      if (!screen) return response(404).json(apiError("not_found"));
      screen.name = name;
      return response(200).json({ deviceToken: screen });
    }),
    http.delete("/api/v1/device-tokens/{tokenId}", ({ params, response }) => {
      const at = screens.findIndex((item) => item.id === params.tokenId);
      if (at < 0) return response(404).json(apiError("not_found"));
      screens.splice(at, 1);
      return response(204).empty();
    }),
  ];
  return { handlers, screens };
}

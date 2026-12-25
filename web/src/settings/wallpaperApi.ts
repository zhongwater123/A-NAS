import { APIError, call, client, rawBody } from "../api/client";
import { expectedStatus } from "../api/expectedStatus";
import type { Wallpaper, WallpaperStyle } from "../api.generated";

// Only Settings writes the wallpaper, so the desktop's first load
// (desktop/api.ts) goes without these calls.
const middleware = [expectedStatus(200)];

// All three writes return the wallpaper, which is their save receipt. The
// client checks that shape for the GET only.
async function receipt(request: Promise<{ data?: Wallpaper; error?: unknown; response: Response }>) {
  const data = await call(request);
  const { responseValidators } = await import("../api.validators.generated");
  if (!responseValidators["GET /api/v1/wallpaper 200"](data)) throw new APIError(200, "malformed_response");
  return data;
}

export const updateWallpaperStyle = (style: WallpaperStyle, signal: AbortSignal) =>
  receipt(client.PATCH("/api/v1/wallpaper", { body: { style }, signal, middleware }));
export const uploadWallpaper = (picture: Blob, signal: AbortSignal) =>
  receipt(
    client.PUT("/api/v1/wallpaper/image", {
      ...rawBody(picture),
      headers: { "Content-Type": picture.type || "image/jpeg" },
      signal,
      middleware,
    }),
  );
export const resetWallpaper = (signal: AbortSignal) =>
  receipt(client.DELETE("/api/v1/wallpaper/image", { signal, middleware }));

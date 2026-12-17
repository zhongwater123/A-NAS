import { APIError, call, client, normalizeAPIError, rawBody } from "../api/client";
import type {
  HostStateResponse,
  LocalDisplay,
  MetricsResponse,
  Notification,
  Wallpaper,
  WallpaperStyle,
} from "../api.generated";

export type HostState = HostStateResponse;
export type HostMetrics = MetricsResponse;
// A run of one of the member's VNAS scheduled tasks that finished; at most one waits per task.
export type AssistantTaskNotice = NonNullable<Notification["task"]>;

export const readHostState = (signal?: AbortSignal): Promise<HostState> =>
  call(client.GET("/api/v1/host-state", { signal }));
export const readHostMetrics = (signal?: AbortSignal): Promise<HostMetrics> =>
  call(client.GET("/api/v1/metrics", { signal }));

// readLocalDisplay needs no session: the sign-in page on the local console reads it too.
export const readLocalDisplay = () => call(client.GET("/api/v1/local-display"));
export const updateLocalDisplay = (sleepAfterMinutes: LocalDisplay["sleepAfterMinutes"]) =>
  call(client.PUT("/api/v1/local-display", { body: { sleepAfterMinutes } }));
type WallpaperReply = Promise<{ data?: Wallpaper; error?: unknown; response: Response }>;
async function wallpaperReceipt(request: WallpaperReply, write = false): Promise<Wallpaper> {
  const reply = await request.catch((caught: unknown) => {
    throw normalizeAPIError(caught);
  });
  const data = await call(Promise.resolve(reply));
  if (reply.response.status !== 200 || !data) throw new APIError(reply.response.status, "malformed_response");
  if (write) {
    // The normal GET already uses this generated shape in the client. All
    // three writes return the same wallpaper, which is their save receipt.
    const { responseValidators } = await import("../api.validators.generated");
    if (!responseValidators["GET /api/v1/wallpaper 200"](data)) throw new APIError(200, "malformed_response");
  }
  return data;
}

export const readWallpaper = (signal: AbortSignal) =>
  wallpaperReceipt(client.GET("/api/v1/wallpaper", { signal, cache: "no-store" }));
export const updateWallpaperStyle = (style: WallpaperStyle, signal: AbortSignal) =>
  wallpaperReceipt(client.PATCH("/api/v1/wallpaper", { body: { style }, signal }), true);
export const uploadWallpaper = (picture: Blob, signal: AbortSignal) =>
  wallpaperReceipt(
    client.PUT("/api/v1/wallpaper/image", {
      ...rawBody(picture),
      headers: { "Content-Type": picture.type || "image/jpeg" },
      signal,
    }),
    true,
  );
export const resetWallpaper = (signal: AbortSignal) =>
  wallpaperReceipt(client.DELETE("/api/v1/wallpaper/image", { signal }), true);
// A version names one picture for good, so the browser keeps it cached.
export const wallpaperImageURL = (version: string) => `/api/v1/wallpaper/image?v=${encodeURIComponent(version)}`;

export const listNotifications = async () => (await call(client.GET("/api/v1/notifications"))).items;
export const acknowledgeNotification = (notificationId: string) =>
  call(client.POST("/api/v1/notifications/{notificationId}/acknowledge", { params: { path: { notificationId } } }));

import { QueryClient, useQuery } from "@tanstack/react-query";
import { type CSSProperties, createContext, use, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { watchSession } from "../api/client";
import type { Wallpaper, WallpaperStyle } from "../api.generated";
import defaultWallpaperURL from "../assets/a-nas-wallpaper.webp";
import { usePageVisible } from "../ui/usePageVisible";
import { readWallpaper, wallpaperImageURL } from "./api";

// Every desktop draws the wallpaper an administrator chose in 设置 → 个性化.
// Open desktops read it again every minute and when they come back into view,
// so a change reaches the local console and other browsers without a reload.

export const wallpaperRefreshMs = 60_000;
// backdrop shows wherever the picture does not reach; it is the default
// wallpaper's navy, which the server also puts behind transparent pixels.
export const wallpaperBackdrop = "#031127";
const defaultWallpaperSize = { width: 1448, height: 1086 };

export type WallpaperWrite = (signal: AbortSignal, assertCurrent: () => void) => Promise<Wallpaper>;
type WallpaperView = { wallpaper: Wallpaper | undefined; busy: boolean };
type WallpaperOwner = WallpaperView & {
  save: (action: WallpaperWrite, optimisticStyle?: WallpaperStyle) => Promise<boolean>;
  refreshOnOpen: () => void;
};
const fallbackWallpaper: Wallpaper = { style: "fill" };
const keyFor = (epoch: number) => ["desktop", "wallpaper", epoch] as const;

export const WallpaperContext = createContext<WallpaperOwner | undefined>(undefined);

export function useWallpaper() {
  const owner = use(WallpaperContext);
  if (!owner) throw new Error("Wallpaper requires a desktop owner");
  return owner;
}

// The query client belongs to one signed-in desktop, shared by the drawing
// and the settings preview. Changing the session discards the entire cache.
export function useWallpaperOwner(userId: string, sessionToken: string): WallpaperOwner {
  const [client] = useState(() => new QueryClient());
  const [scope, setScope] = useState({ userId, sessionToken, epoch: 0 });
  if (scope.userId !== userId || scope.sessionToken !== sessionToken) {
    setScope({ userId, sessionToken, epoch: scope.epoch + 1 });
  }
  const wallpaperKey = useMemo(() => keyFor(scope.epoch), [scope.epoch]);
  const visible = usePageVisible();
  const active = useRef<{ scope: typeof scope; signedIn: () => boolean }>(undefined);
  const writing = useRef<{ scope: typeof scope; controller: AbortController }>(undefined);
  const refreshAfterSave = useRef(false);
  const owns = useCallback(() => active.current?.scope === scope && active.current.signedIn(), [scope]);

  useEffect(() => {
    active.current = { scope, signedIn: watchSession() };
    return () => {
      active.current = undefined;
      refreshAfterSave.current = false;
      writing.current?.controller.abort();
      writing.current = undefined;
      void client.cancelQueries({ queryKey: wallpaperKey, exact: true });
    };
  }, [client, scope, wallpaperKey]);
  useEffect(() => {
    client.mount();
    return () => client.unmount();
  }, [client]);

  const query = useQuery(
    {
      queryKey: wallpaperKey,
      queryFn: async ({ signal }) => {
        if (!owns() || document.hidden || writing.current?.scope === scope) {
          throw new DOMException("Wallpaper read inactive", "AbortError");
        }
        const result = await readWallpaper(signal);
        signal.throwIfAborted();
        if (!owns() || document.hidden) throw new DOMException("Wallpaper read inactive", "AbortError");
        return result;
      },
      enabled: visible,
      refetchInterval: () => (writing.current ? false : wallpaperRefreshMs),
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: false,
      gcTime: 0,
      // The local console reaches the NAS even with its network down.
      networkMode: "always",
    },
    client,
  );

  useEffect(() => {
    if (!visible) void client.cancelQueries({ queryKey: wallpaperKey, exact: true });
  }, [client, visible, wallpaperKey]);

  const refetch = query.refetch;
  const refreshOnOpen = useCallback(() => {
    if (!owns() || document.hidden) return;
    if (writing.current?.scope === scope) refreshAfterSave.current = true;
    else void refetch({ cancelRefetch: false });
  }, [scope, owns, refetch]);

  // A write in flight, for the busy state and the style it shows meanwhile.
  // Plain state, not useMutation: the desktop's first load carries this file
  // (web/.size-limit.js), and only Settings ever writes.
  const [inFlight, setInFlight] = useState<{ epoch: number; optimisticStyle?: WallpaperStyle }>();
  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden) refreshOnOpen();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [refreshOnOpen]);
  const save = useCallback<WallpaperOwner["save"]>(
    async (action, optimisticStyle) => {
      if (!owns() || writing.current) return false;
      const controller = new AbortController();
      const attempt = { scope, controller };
      writing.current = attempt;
      try {
        await client.cancelQueries({ queryKey: wallpaperKey, exact: true });
        if (!owns()) return false;
        const epoch = scope.epoch;
        const assertCurrent = () => {
          controller.signal.throwIfAborted();
          if (epoch !== scope.epoch || !owns()) throw new DOMException("Wallpaper session changed", "AbortError");
        };
        assertCurrent();
        setInFlight({ epoch, optimisticStyle });
        const confirmed = await action(controller.signal, assertCurrent);
        if (!owns()) return false;
        client.setQueryData(wallpaperKey, confirmed);
        return true;
      } catch (caught) {
        if (!owns()) return false;
        throw caught;
      } finally {
        if (writing.current === attempt) {
          setInFlight(undefined);
          writing.current = undefined;
          if (refreshAfterSave.current) {
            refreshAfterSave.current = false;
            refreshOnOpen();
          }
        }
      }
    },
    [client, owns, refreshOnOpen, scope, wallpaperKey],
  );
  // Reading again without data clears the query's error, not its count, so
  // the default wallpaper stays until a read succeeds.
  const wallpaper = query.data ?? (query.errorUpdateCount > 0 ? fallbackWallpaper : undefined);
  const busy = inFlight?.epoch === scope.epoch;
  const style = busy ? inFlight.optimisticStyle : undefined;
  return useMemo(
    () => ({
      wallpaper: wallpaper && style ? { ...wallpaper, style } : wallpaper,
      busy,
      save,
      refreshOnOpen,
    }),
    [wallpaper, style, busy, save, refreshOnOpen],
  );
}

// WallpaperPicture is a picture as the desktop draws it, at its own size.
export interface WallpaperPicture {
  url: string;
  width: number;
  height: number;
}

export function wallpaperPicture(wallpaper: Wallpaper): WallpaperPicture {
  const picture = wallpaper.image;
  return picture
    ? { url: wallpaperImageURL(picture.version), width: picture.width, height: picture.height }
    : { url: defaultWallpaperURL, ...defaultWallpaperSize };
}

// wallpaperBackground draws wallpaper as CSS backgrounds; before the first
// read it is plain backdrop.
export function wallpaperBackground(wallpaper: Wallpaper | undefined, scale = 1): CSSProperties {
  if (!wallpaper) return { backgroundColor: wallpaperBackdrop, backgroundImage: "none" };
  return drawWallpaper(wallpaper.style, wallpaperPicture(wallpaper), scale);
}

// drawWallpaper lays picture out in style. scale shrinks the picture's own
// size for 居中 and 平铺, so a small preview of the desktop shows them in
// proportion.
export function drawWallpaper(style: WallpaperStyle, picture: WallpaperPicture, scale = 1): CSSProperties {
  const natural = `${Math.max(1, picture.width * scale)}px ${Math.max(1, picture.height * scale)}px`;
  const layout: Record<
    WallpaperStyle,
    Pick<CSSProperties, "backgroundSize" | "backgroundRepeat" | "backgroundPosition">
  > = {
    fill: { backgroundSize: "cover", backgroundRepeat: "no-repeat", backgroundPosition: "center" },
    fit: { backgroundSize: "contain", backgroundRepeat: "no-repeat", backgroundPosition: "center" },
    stretch: { backgroundSize: "100% 100%", backgroundRepeat: "no-repeat", backgroundPosition: "center" },
    center: { backgroundSize: natural, backgroundRepeat: "no-repeat", backgroundPosition: "center" },
    tile: { backgroundSize: natural, backgroundRepeat: "repeat", backgroundPosition: "left top" },
  };
  return { backgroundColor: wallpaperBackdrop, backgroundImage: `url("${picture.url}")`, ...layout[style] };
}

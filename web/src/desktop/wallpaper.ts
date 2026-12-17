import { type CSSProperties, createContext, use, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { watchSession } from "../api/client";
import type { Wallpaper, WallpaperStyle } from "../api.generated";
import defaultWallpaperURL from "../assets/a-nas-wallpaper.webp";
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
type Lease = { userId: string; sessionToken: string };
type Opening = {
  lease: Lease;
  signedIn: () => boolean;
  accepted?: Wallpaper;
  read?: AbortController;
  write?: AbortController;
  refreshAfterSave: boolean;
};

export const WallpaperContext = createContext<WallpaperOwner | undefined>(undefined);

export function useWallpaper() {
  const owner = use(WallpaperContext);
  if (!owner) throw new Error("Wallpaper requires a desktop owner");
  return owner;
}

function cancelRead(opening: Opening) {
  const read = opening.read;
  opening.read = undefined;
  read?.abort();
}

// The signed-in desktop owns both its drawing and the Settings preview.
// App keys the desktop by account; no wallpaper data is kept across desktops.
export function useWallpaperOwner(userId: string, sessionToken: string): WallpaperOwner {
  const lease = useMemo(() => ({ userId, sessionToken }), [userId, sessionToken]);
  const [view, setView] = useState<(WallpaperView & { lease: Lease }) | undefined>();
  if (view && view.lease !== lease) setView(undefined);
  const current = useRef<Opening>(undefined);
  const owns = useCallback((opening: Opening) => current.current === opening && opening.signedIn(), []);

  const refresh = useCallback(
    (opening: Opening) => {
      if (!owns(opening) || document.hidden) return;
      if (opening.write) {
        // A requested refresh waits for the receipt rather than reading an
        // older server value over the chosen preview.
        opening.refreshAfterSave = true;
        return;
      }
      cancelRead(opening);
      const read = new AbortController();
      opening.read = read;
      const publish = (wallpaper?: Wallpaper) => {
        if (!owns(opening) || opening.read !== read) return;
        opening.read = undefined;
        if (!wallpaper && opening.accepted) return;
        opening.accepted = wallpaper ?? { style: "fill" };
        setView({ lease: opening.lease, wallpaper: opening.accepted, busy: false });
      };
      void readWallpaper(read.signal).then(publish, () => publish());
    },
    [owns],
  );

  useEffect(() => {
    const opening: Opening = { lease, signedIn: watchSession(), refreshAfterSave: false };
    current.current = opening;
    const load = () => refresh(opening);
    const visibility = () => (document.hidden ? cancelRead(opening) : load());
    load();
    const timer = window.setInterval(load, wallpaperRefreshMs);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      current.current = undefined;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
      cancelRead(opening);
      opening.write?.abort();
    };
  }, [lease, refresh]);

  const refreshOnOpen = useCallback(() => {
    const opening = current.current;
    // An opening needs a fresh read, but can use one this desktop has
    // already started. It does not install a second timer or listener.
    if (opening?.lease === lease && !opening.read) refresh(opening);
  }, [lease, refresh]);

  const save = useCallback<WallpaperOwner["save"]>(
    async (action, optimisticStyle) => {
      const opening = current.current;
      if (!opening || opening.lease !== lease || !owns(opening) || opening.write) return false;
      const write = new AbortController();
      opening.write = write;
      cancelRead(opening);
      const previous = opening.accepted;
      setView({
        lease,
        wallpaper: previous && optimisticStyle ? { ...previous, style: optimisticStyle } : previous,
        busy: true,
      });
      try {
        const confirmed = await action(write.signal, () => {
          write.signal.throwIfAborted();
          if (!owns(opening)) throw new DOMException("Wallpaper session changed", "AbortError");
        });
        if (!owns(opening)) return false;
        opening.accepted = confirmed;
        return true;
      } catch (caught) {
        // No read that started before this attempt can become the rollback.
        if (!owns(opening)) return false;
        throw caught;
      } finally {
        if (owns(opening)) {
          opening.write = undefined;
          setView({ lease: opening.lease, wallpaper: opening.accepted, busy: false });
          if (opening.refreshAfterSave) {
            opening.refreshAfterSave = false;
            refresh(opening);
          }
        }
      }
    },
    [lease, owns, refresh],
  );
  const shown = view?.lease === lease ? view : undefined;
  return useMemo(
    () => ({ wallpaper: shown?.wallpaper, busy: shown?.busy ?? false, save, refreshOnOpen }),
    [shown, save, refreshOnOpen],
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

import { type CSSProperties, useLayoutEffect, useRef, useState } from "react";

import type { WallpaperStyle } from "../api.generated";
import { drawWallpaper, type WallpaperPicture } from "../desktop/wallpaper";
import styles from "./settings.module.css";

function readScreen() {
  return { width: Math.max(1, window.innerWidth), height: Math.max(1, window.innerHeight) };
}

// DesktopPreview draws a small copy of this browser's desktop with picture
// laid out in style, so 居中 and 平铺 show the picture's size against the
// screen it will fill. The faint rail, status bar and dock only place it.
export function DesktopPreview({
  picture,
  style,
  label,
}: {
  picture?: WallpaperPicture;
  style: WallpaperStyle;
  label: string;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    setWidth(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const [screen, setScreen] = useState(readScreen);
  useLayoutEffect(() => {
    const resize = () => setScreen(readScreen());
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  // The preview's responsive width can itself depend on the committed aspect ratio.
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined" && frame.current) {
      setWidth(frame.current.getBoundingClientRect().width);
    }
  }, [screen]);
  const scale = width > 0 ? width / screen.width : 0.2;
  return (
    <div
      ref={frame}
      className={styles.pzPreview}
      role="img"
      aria-label={label}
      style={
        {
          aspectRatio: `${screen.width} / ${screen.height}`,
          "--pz-aspect": screen.width / screen.height,
          ...(picture ? drawWallpaper(style, picture, scale) : {}),
        } as CSSProperties
      }
    >
      <span className={styles.pzPreviewRail} aria-hidden="true" />
      <span className={styles.pzPreviewStatus} aria-hidden="true" />
      <span className={styles.pzPreviewDock} aria-hidden="true" />
    </div>
  );
}

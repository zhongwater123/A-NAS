import { useEffect, useRef, useState } from "react";

import leftPhotos from "./left-photos.webp";
import { createRibbonRenderer, runRibbon, type Side } from "./ribbonRenderer";
import rightPhotos from "./right-photos.webp";
import styles from "./start.module.css";

const photosOf = { left: leftPhotos, right: rightPhotos };

// Ribbon is the moving band of photos on one side of the title. Where the
// browser cannot draw it, the still artwork takes its place.
export function Ribbon({ side }: { side: Side }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<"loading" | "moving" | "still">("loading");
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let stop: (() => void) | undefined;
    let gone = false;
    const photos = new Image();
    const start = async () => {
      if (typeof WebGL2RenderingContext === "undefined") return setState("still");
      photos.src = photosOf[side];
      const loaded = await photos.decode().then(
        () => true,
        () => false,
      );
      if (gone) return;
      const renderer = loaded ? createRibbonRenderer(element, side, photos) : null;
      if (!renderer) return setState("still");
      const pause = runRibbon(element, renderer);
      stop = () => {
        pause();
        renderer.free();
      };
      setState("moving");
    };
    // The graphics driver may take the canvas back at any time.
    const lost = () => {
      stop?.();
      stop = undefined;
      setState("still");
    };
    element.addEventListener("webglcontextlost", lost);
    void start();
    return () => {
      gone = true;
      element.removeEventListener("webglcontextlost", lost);
      stop?.();
    };
  }, [side]);
  return (
    <div aria-hidden="true" className={side === "left" ? styles.leftRibbon : styles.rightRibbon} data-state={state}>
      {state !== "still" && <canvas ref={canvas} />}
    </div>
  );
}

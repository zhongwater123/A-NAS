import { Maximize, Minimize } from "lucide-react";
import { type RefObject, useSyncExternalStore } from "react";

import { messages } from "../../ui/messages";

const onFullScreenChange = (changed: () => void) => {
  document.addEventListener("fullscreenchange", changed);
  return () => document.removeEventListener("fullscreenchange", changed);
};

export function FullScreen({ target, className }: { target: RefObject<HTMLElement | null>; className?: string }) {
  // Its own full screen only: the window may fill the screen too (全屏, the
  // title bar's). Leaving the preview's from this button goes back to the
  // window's; Esc is the browser's and leaves both.
  const full = useSyncExternalStore(
    onFullScreenChange,
    () => target.current !== null && document.fullscreenElement === target.current,
  );
  const turn = () => {
    const done = full ? document.exitFullscreen() : target.current?.requestFullscreen?.();
    void done?.catch(() => undefined);
  };
  return (
    <button
      type="button"
      className={className}
      aria-label={messages.fullScreen}
      aria-pressed={full}
      title={messages.fullScreen}
      onClick={turn}
    >
      {full ? <Minimize size={16} /> : <Maximize size={16} />}
    </button>
  );
}

import { Minimize2 } from "lucide-react";

import { useWindowFullscreen } from "../../desktop/windowFullscreen";
import { messages } from "./messages";
import styles from "./venus.module.css";

// ExitFullScreen ends the window's full screen from each page's top bar: the
// title bar's 退出全屏 is off the screen then, and a touch screen has no Esc
// (交叉评审 #1076). It shows only while the window fills the screen.
export function ExitFullScreen() {
  const { full, toggle } = useWindowFullscreen();
  if (!full) return null;
  return (
    <button type="button" className={styles.exitFullScreen} onClick={toggle}>
      <Minimize2 size={14} aria-hidden />
      {messages.exitFullScreen}
    </button>
  );
}

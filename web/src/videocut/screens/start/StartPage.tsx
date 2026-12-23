import { StartScreen } from "../../app/start";
import { ExitFullScreen } from "../../ui/ExitFullScreen";
import { ImportPanel } from "./ImportPanel";
import styles from "./start.module.css";
import { WorkCards } from "./WorkCards";

// StartPage is the start page (docs/specs/venus-v2-import.md): 导入视频 and
// the member's works below.
export function StartPage() {
  return (
    <StartScreen>
      <div className={styles.page}>
        <header className={styles.top}>
          <span className={styles.brand}>
            <svg viewBox="0 0 43 33" fill="currentColor" aria-hidden="true">
              <path d="M0 31 16 2h9L9 31zm13 0L27 6l15 25H31L26 21l-5 10Z" />
            </svg>
            A-NAS
          </span>
          <ExitFullScreen />
        </header>
        <ImportPanel />
        <WorkCards />
      </div>
    </StartScreen>
  );
}

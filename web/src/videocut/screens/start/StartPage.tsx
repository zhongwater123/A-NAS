import { StartScreen } from "../../app/start";
import { ExitFullScreen } from "../../ui/ExitFullScreen";
import { messages } from "../../ui/messages";
import styles from "../layout.module.css";
import { ImportPanel } from "./ImportPanel";
import { WorkCards } from "./WorkCards";

// The start page (M1, M2): the import panel in the middle (M2-1, M2-2), the
// projects below (M1-1 to M1-3).
export function StartPage() {
  return (
    <StartScreen>
      <div className={styles.page}>
        <header className={styles.topBar}>
          <h1>{messages.title}</h1>
          <ExitFullScreen />
        </header>
        <div className={styles.start}>
          <ImportPanel />
          <WorkCards />
        </div>
      </div>
    </StartScreen>
  );
}

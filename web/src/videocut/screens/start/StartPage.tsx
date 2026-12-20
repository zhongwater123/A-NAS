import { ExitFullScreen } from "../../ui/ExitFullScreen";
import { ImportPanel } from "./ImportPanel";
import styles from "./start.module.css";
import { WorkCards } from "./WorkCards";
export function StartPage() {
  return (
    <div className={styles.page}>
      <header className={styles.top}>
        A-NAS
        <ExitFullScreen />
      </header>
      <ImportPanel />
      <WorkCards />
    </div>
  );
}

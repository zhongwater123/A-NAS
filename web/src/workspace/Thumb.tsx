import { FileCode2 } from "lucide-react";
import { useState } from "react";

import { viewURL, type WorkspacePageSummary } from "./api";
import styles from "./workspace.module.css";

// Every sheet loads its whole page again, so a page larger than this shows
// a glyph instead.
const liveLimit = 2 << 20;

// Thumb is a page as it looks, on its sheet in the window: the latest
// version in a frame laid out 1280 px wide and scaled to the sheet. The frame
// is sandboxed with nothing allowed, so no script of the page runs before a
// member opens it (ADR 0040); what a page draws only with scripts is missing
// here. It is decoration: the sheet's link names the page. It shows the top
// of the page without the scrollbar a taller page would have.
export function Thumb({ page }: { page: WorkspacePageSummary }) {
  const src = viewURL(page.id, page.latest.version);
  const [loaded, setLoaded] = useState<string>();
  if (page.latest.size > liveLimit) {
    return (
      <span className={styles.wsThumbGlyph}>
        <FileCode2 aria-hidden="true" />
      </span>
    );
  }
  return (
    <>
      {loaded !== src && <span className={styles.wsThumbWait} />}
      <iframe
        key={src}
        className={`${styles.wsThumbFrame} ${loaded === src ? styles.loaded : ""}`}
        src={src}
        title={`缩略图：${page.title}`}
        sandbox=""
        scrolling="no"
        loading="lazy"
        tabIndex={-1}
        aria-hidden="true"
        onLoad={() => setLoaded(src)}
      />
    </>
  );
}

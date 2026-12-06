import { useQuery } from "@tanstack/react-query";
import { FileX2, LogIn, RotateCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { onSessionEnded, setSession } from "../api/client";
import type { Session } from "../api.generated";
import { currentSession } from "../auth/api";
import { DeviceScreenSaver } from "../desktop/DeviceScreenSaver";
import { isLocalConsole } from "../lib/localConsole";
import { loadPeople } from "../people/people";
import { getPage } from "./api";
import { PageView, pageKey } from "./PageView";
import { WorkspaceQueries } from "./queries";
import styles from "./workspace.module.css";

const tabClass = styles.wsApp;

// PageTab is one shared page on its own in a browser tab (workspace.html,
// served at /workspace/{pageId}): the page fills the tab, in the same
// sandboxed frame as ever (ADR 0040), under a thin bar. The tab signs in with
// the desktop's session. On the device's own screen a tab has no browser
// bar, so 关闭 takes the member back to the desktop, and the tab is what the
// screen shows, so it keeps the desktop's screen saver and 息屏, which only
// the device's own screen downloads (DeviceScreenSaver.tsx). version is the
// one a link asked for, which the tab opens first.
export function PageTab({ pageId, version }: { pageId: string; version?: number }) {
  // undefined while it asks, null when nobody is signed in.
  const [session, setSessionState] = useState<Session | null>();
  return (
    <>
      <SignedIn pageId={pageId} version={version} session={session} onSession={setSessionState} />
      {/* The sign-in message has no screen saver but still goes black, as on the desktop. */}
      <DeviceScreenSaver videos={Boolean(session)} />
    </>
  );
}

function SignedIn({
  pageId,
  version,
  session,
  onSession: setSessionState,
}: {
  pageId: string;
  version?: number;
  session: Session | null | undefined;
  onSession: (session: Session | null) => void;
}) {
  useEffect(() => {
    let active = true;
    currentSession().then(
      (value) => active && setSessionState(value),
      () => active && setSessionState(null),
    );
    return () => {
      active = false;
    };
  }, [setSessionState]);
  useEffect(() => {
    if (!session) return;
    // Names and faces, as the desktop shows them.
    void loadPeople();
    return onSessionEnded(() => {
      setSession();
      setSessionState(null);
    });
  }, [session, setSessionState]);

  if (session === undefined) {
    return (
      <div className={tabClass}>
        <div className={styles.wsCentered}>
          <span className="loader" role="status" aria-label="正在打开页面" />
        </div>
      </div>
    );
  }
  if (session === null) {
    return (
      <div className={tabClass}>
        <div className={styles.wsCentered}>
          <LogIn className={styles.wsCenteredIcon} aria-hidden="true" />
          <p>请先登录 A-NAS 桌面</p>
          <div className={styles.wsActions}>
            <a className={`${styles.wsButton} ${styles.primary}`} href="/" target="_blank" rel="noopener">
              打开桌面
            </a>
            <button type="button" className={styles.wsButton} onClick={() => window.location.reload()}>
              <RotateCw size={15} aria-hidden="true" />
              重新载入
            </button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <WorkspaceQueries className={tabClass}>
      <Tab pageId={pageId} version={version} userId={session.user.id} />
    </WorkspaceQueries>
  );
}

function Tab({ pageId, version, userId }: { pageId: string; version?: number; userId: string }) {
  const [gone, setGone] = useState(false);
  const onGone = useCallback(() => setGone(true), []);
  const onBack = useCallback(() => setGone(false), []);
  // PageView reads the page; this only follows its title.
  const title = useQuery({
    queryKey: pageKey(pageId),
    queryFn: ({ signal }) => getPage(pageId, signal),
    enabled: false,
  }).data?.title;
  useEffect(() => {
    document.title = title ? `${title} · 共享工作区` : "共享工作区";
  }, [title]);
  const close = isLocalConsole() ? () => window.close() : undefined;
  return (
    <div className={tabClass}>
      {gone ? (
        <Gone pageId={pageId} onBack={onBack} onClose={close} />
      ) : (
        <PageView pageId={pageId} opening={version} userId={userId} onGone={onGone} onClose={close} />
      )}
    </div>
  );
}

// Gone is a page deleted while its tab was open. It goes on reading the page
// while the tab can be seen, so that the page comes back here when someone
// takes it out of the trash: 撤销 on the deleter's toast, or 恢复.
function Gone({ pageId, onBack, onClose }: { pageId: string; onBack: () => void; onClose?: () => void }) {
  const query = useQuery({
    queryKey: pageKey(pageId),
    queryFn: ({ signal }) => getPage(pageId, signal),
    refetchInterval: 3_000,
    refetchIntervalInBackground: false,
  });
  // The page as it was before it went is still in the cache: only a new
  // answer brings it back.
  const back = query.status === "success";
  useEffect(() => {
    if (back) onBack();
  }, [back, onBack]);
  return (
    <div className={styles.wsCentered}>
      <FileX2 className={styles.wsCenteredIcon} aria-hidden="true" />
      <p>这个页面已被删除</p>
      {onClose && (
        <button type="button" className={styles.wsButton} onClick={onClose}>
          关闭
        </button>
      )}
    </div>
  );
}

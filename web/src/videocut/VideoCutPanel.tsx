import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { use, useMemo, useRef, useState } from "react";

import {
  isGone,
  NavContext,
  Poll,
  type Route,
  ShownProvider,
  staleWork,
  useLocalAnswers,
  useUploadingHere,
  useUploadLabel,
  useWindowShown,
  useWork,
  useWorkAnnouncements,
} from "./app/shell";
import { pageOf } from "./lib/pages";
import { CutPage } from "./screens/cut/CutPage";
import layout from "./screens/layout.module.css";
import { PreparePage } from "./screens/prepare/PreparePage";
import { StartPage } from "./screens/start/StartPage";
import { UploadStallBanner } from "./UploadStallBanner";
import { Empty } from "./ui/Empty";
import { messages } from "./ui/messages";
import styles from "./ui/venus.module.css";
import { WindowRoot } from "./ui/windowRoot";
import { VenusProviders } from "./VenusProviders";

// VideoCutPanel is the 剪辑中心 window as Venus (docs/specs/venus.md): the
// start page, or a project opened, which shows the prepare or the film page
// by its state on the server (lib/pages.ts). Data comes through TanStack
// Query (#271), which loads with this window only; what polls stops while
// the window is minimized (shown.ts). poll is for tests.
// The Fake preview answers Venus's operations from the stand-ins until VideoCut
// serves them; any other build leaves this, and the stand-ins, out.
const standIns =
  import.meta.env.VITE_VIDEOCUT_STANDINS === "1"
    ? import("./mocks/browser").then((module) => module.startStandIns())
    : undefined;

export function VideoCutPanel({ poll = 5_000 }: { poll?: number }) {
  if (standIns) use(standIns);
  return <VenusShell poll={poll} Home={StartPage} Film={CutPage} />;
}

export function VenusShell({ poll, Home, Film }: { poll: number; Home: typeof StartPage; Film: typeof CutPage }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 2_000, refetchOnWindowFocus: false } } }),
  );
  const [route, setRoute] = useState<Route>({ page: "start" });
  const nav = useMemo(
    () => ({
      toStart: () => setRoute({ page: "start" }),
      backFromWork: (workId: string) =>
        setRoute((current) => (current.page === "work" && current.workId === workId ? { page: "start" } : current)),
      openWork: (workId: string) => {
        // A background job may have finished just after the list was read.
        staleWork(client, workId);
        setRoute({ page: "work", workId });
      },
    }),
    [client],
  );
  const root = useRef<HTMLDivElement>(null);
  const shown = useWindowShown(root);
  useUploadLabel(messages.uploadLabel);
  return (
    <QueryClientProvider client={client}>
      <LocalAnswers />
      <ShownProvider value={shown}>
        <Poll.Provider value={poll}>
          <NavContext.Provider value={nav}>
            <div className={styles.root} ref={root}>
              <WindowRoot.Provider value={root}>
                <VenusProviders>
                  <div className={layout.content}>
                    {route.page === "start" ? (
                      <Home />
                    ) : (
                      <WorkRoute Film={Film} key={route.workId} workId={route.workId} />
                    )}
                  </div>
                </VenusProviders>
              </WindowRoot.Provider>
            </div>
          </NavContext.Provider>
        </Poll.Provider>
      </ShownProvider>
    </QueryClientProvider>
  );
}

// LocalAnswers puts what the server answers this tab's reading of files
// into the window's cache, once for the window.
function LocalAnswers() {
  useLocalAnswers();
  return null;
}

type Film = typeof CutPage;

function WorkRoute({ workId, Film }: { workId: string; Film: Film }) {
  return (
    <>
      <UploadStallBanner workId={workId} />
      <WorkPage workId={workId} Film={Film} />
    </>
  );
}

function WorkPage({ workId, Film }: { workId: string; Film: Film }) {
  const work = useWork(workId);
  const uploadingHere = useUploadingHere(workId);
  // The refinement screen owns its download, scoped to the initiating window.
  useWorkAnnouncements(work.data, Film !== CutPage);
  // A failed read that is not isGone keeps what was read before, or offers
  // to read again.
  if (isGone(work.error)) return <Empty text={messages.workGone} />;
  if (!work.data) {
    if (!work.isError) return null;
    return (
      <Empty
        text={messages.loadFailed}
        action={
          <button type="button" onClick={() => void work.refetch()}>
            {messages.retry}
          </button>
        }
      />
    );
  }
  return pageOf(work.data.state, uploadingHere) === "prepare" ? (
    <PreparePage work={work.data} />
  ) : (
    <Film work={work.data} />
  );
}

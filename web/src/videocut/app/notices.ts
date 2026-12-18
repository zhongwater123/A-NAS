// The desktop's notices of 剪辑中心 (docs/specs/videocut-center.md, 桌面提示),
// for VideoCutNotices.tsx. Each notice shows once on this device until the job
// moves on, or the reason it waits changes.
import { QueryClient, useQuery } from "@tanstack/react-query";
import { useEffect, useReducer, useState } from "react";

import { listNotices, type VideoCutNotice } from "../api/client";
import { toldList } from "./told";

export type { VideoCutNotice };

const POLL_MS = 60_000;
const seen = toldList("videocut-notices-seen");
const noticesKey = ["videocut", "notices"] as const;

const key = (notice: VideoCutNotice) => `${notice.jobId}:${notice.kind}:${notice.detail ?? ""}`;
const visible = () => document.visibilityState === "visible";

// useNotices is the notices not told on this device yet, and dismiss, which
// marks them told. The desktop has no QueryClient of its own, so the notices
// keep theirs, made and mounted with the component.
export function useNotices(): { notices: VideoCutNotice[]; dismiss: () => void } {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  useEffect(() => {
    client.mount();
    return () => client.unmount();
  }, [client]);

  // Asked once a minute while the page is visible, and when it becomes
  // visible again; a hidden page asks nothing. Becoming visible gives up a
  // request still on its way and asks anew, so that an older answer arriving
  // late does not put back what the newer one replaced (waiting for planning,
  // after the film was saved).
  const [shown, setShown] = useState(visible);
  const { data } = useQuery(
    {
      queryKey: noticesKey,
      queryFn: ({ signal }) => listNotices(signal),
      enabled: shown,
      refetchInterval: POLL_MS,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: false,
    },
    client,
  );
  useEffect(() => {
    const change = () => {
      const now = visible();
      setShown(now);
      if (!now) return;
      void client.cancelQueries({ queryKey: noticesKey }).then(() => client.refetchQueries({ queryKey: noticesKey }));
    };
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, [client]);

  // What this device was told is read again with each answer and each
  // dismissal, as another tab may have told some.
  const [, told] = useReducer((n: number) => n + 1, 0);
  const said = seen.read();
  const notices = (data ?? []).filter((notice) => !said.has(key(notice)));

  const dismiss = () => {
    seen.remember(notices.map(key));
    told();
  };
  return { notices, dismiss };
}

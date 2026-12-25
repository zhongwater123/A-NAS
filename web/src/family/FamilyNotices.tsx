// 家庭中心 tells a member, on the desktop, what needs them: a baby's vaccine
// doses coming due and, for guardians, someone asking to join. Closing the
// notice or following it to the window tells the server, which then shows
// that hint on no device again. A notice that hides itself, perhaps on a
// screen nobody was looking at, stays hidden on this page alone and comes
// back on the next visit; on the local console, whose page never leaves, it
// comes back when someone wakes the screen, as 待办's do. Accounts outside the
// family are told nothing.
import { QueryClient, useQuery } from "@tanstack/react-query";
import { HeartHandshake } from "lucide-react";
import { useEffect, useState } from "react";

import { nameOf, usePeople } from "../people/people";
import { DeskNotice } from "../ui/DeskNotice";
import { type FamilyHint, listHints, markHintsSeen } from "./api";
import type { FamilyIntent } from "./FamilyPanel";
import styles from "./notices.module.css";

// The hints are read after signing in, once a minute while the page is in
// view and whenever it comes back into view (TanStack Query, #271): a
// guardian whose desktop stays open, as on the local screen, hears of a join
// request without reloading. A hidden page asks nothing.
const hintsClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnReconnect: false } } });
// Without a QueryClientProvider nothing mounts the client, and an unmounted
// client does not hear the page come back into view.
hintsClient.mount();
const POLL_MS = 60_000;
const noHints: FamilyHint[] = [];

export function FamilyNotices({
  account,
  onWake,
  onOpen,
}: {
  account: string;
  /** On the local console, subscribes to someone waking the screen; the desktop passes it in. */
  onWake?: (listener: () => void) => () => void;
  /** Opens the family window where the notice points. */
  onOpen: (target: FamilyIntent) => void;
}) {
  const people = usePeople();
  // The key carries the account, so the next account signed in on this page
  // never sees what the last one was told.
  const key = ["family", account, "hints"] as const;
  const hints =
    useQuery(
      {
        queryKey: key,
        queryFn: ({ signal }) => listHints(signal),
        refetchInterval: POLL_MS,
        refetchIntervalInBackground: false,
      },
      hintsClient,
    ).data ?? noHints;
  // Hints that hid themselves on this page; the server has not been told.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => onWake?.(() => setHidden(new Set())), [onWake]);

  const showing = hints.filter((hint) => !hidden.has(hint.key));
  const hide = () => setHidden((current) => new Set([...current, ...showing.map((hint) => hint.key)]));
  const dismiss = () => {
    const keys = showing.map((hint) => hint.key);
    // A read on its way would bring the hints back before the server hears
    // they were seen.
    void hintsClient.cancelQueries({ queryKey: key });
    hintsClient.setQueryData(key, (current?: FamilyHint[]) => current?.filter((hint) => !keys.includes(hint.key)));
    if (keys.length) void markHintsSeen(keys).catch(() => undefined);
  };

  if (!showing.length) return null;
  return (
    <DeskNotice
      className={styles.fnNotice}
      label="家庭中心提醒"
      source="家庭中心"
      icon={<HeartHandshake />}
      lines={summarize(showing, (username) => nameOf(people, username))}
      onOpen={() => onOpen(destination(showing))}
      onDismiss={dismiss}
      onHide={hide}
    />
  );
}

// destination is where 去看看 leads: the family's members when someone asks
// to join, as the notice asks a guardian to answer; otherwise the vaccine
// schedule of the first baby with a dose due.
export function destination(hints: FamilyHint[]): FamilyIntent {
  if (hints.some((hint) => hint.kind === "join_request")) return { board: "family" };
  const dose = hints.find((hint) => hint.kind === "vaccine" && hint.babyId);
  return dose ? { babyId: dose.babyId, board: "vaccines" } : {};
}

// summarize turns the hints into a line per baby and one for join requests,
// naming requesters as the desktop does.
export function summarize(hints: FamilyHint[], name: (username: string) => string = (username) => username): string[] {
  const lines: string[] = [];
  const byBaby = new Map<string, FamilyHint[]>();
  for (const hint of hints) {
    if (hint.kind !== "vaccine" || !hint.babyId) continue;
    byBaby.set(hint.babyId, [...(byBaby.get(hint.babyId) ?? []), hint]);
  }
  for (const doses of byBaby.values()) {
    const first = doses[0];
    lines.push(
      doses.length === 1
        ? `${first.babyName}的${first.vaccine}第 ${first.dose} 剂快到接种时间了`
        : `${first.babyName}有 ${doses.length} 剂疫苗可以预约接种`,
    );
  }
  const requests = hints.filter((hint) => hint.kind === "join_request");
  if (requests.length === 1) lines.push(`${name(requests[0].username ?? "")}想以“${requests[0].role}”的身份加入家庭`);
  else if (requests.length > 1) lines.push(`${requests.length} 位家人申请加入家庭`);
  return lines;
}

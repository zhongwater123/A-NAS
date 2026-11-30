// 家庭中心 tells a member once, on the desktop, what needs them: a baby's
// vaccine doses coming due and, for guardians, someone asking to join. The
// server remembers what each member was told, so a hint shows once across
// devices. Accounts outside the family are told nothing.
import { QueryClient, useQuery } from "@tanstack/react-query";
import { HeartHandshake } from "lucide-react";

import { nameOf, usePeople } from "../people/people";
import { DeskNotice } from "../ui/DeskNotice";
import { type FamilyHint, listHints, markHintsSeen } from "./api";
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
// Every key carries the account, so the next account signed in on this page
// never sees what the last one was told.
const hintsKey = (account: string) => ["family", account, "hints"] as const;

export function FamilyNotices({ account, onOpen }: { account: string; onOpen: () => void }) {
  const people = usePeople();
  const key = hintsKey(account);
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

  const dismiss = () => {
    const keys = hints.map((hint) => hint.key);
    // A read on its way would bring the hints back before the server hears
    // they were seen.
    void hintsClient.cancelQueries({ queryKey: key });
    hintsClient.setQueryData(key, noHints);
    if (keys.length) void markHintsSeen(keys).catch(() => undefined);
  };

  if (!hints.length) return null;
  return (
    <DeskNotice
      className={styles.fnNotice}
      label="家庭中心提醒"
      source="家庭中心"
      icon={<HeartHandshake />}
      lines={summarize(hints, (username) => nameOf(people, username))}
      onOpen={onOpen}
      onDismiss={dismiss}
    />
  );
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

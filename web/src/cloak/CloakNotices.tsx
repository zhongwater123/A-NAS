// 隐形斗篷 tells a member, on the desktop, what waits for them in their cloak
// (docs/architecture/cloak.md#桌面提示): a link to click, material asked for,
// a refusal, a bounce, a broker past its deadline, a reply to judge, a DROP
// step or a missing mailbox. Closing the notice or following it to the
// settings tells the device, which then shows that thing on no device again;
// a case that moves on is a new thing. A notice that hides itself stays
// hidden on this page alone. On the local console, the family's screen, it
// says only how many things wait, and closing it there tells the device
// nothing: whoever closed it may not be the member. A device with the cloak
// off answers cloak_unavailable, and the desktop stops asking.
import { QueryClient, useQuery } from "@tanstack/react-query";
import { EyeOff } from "lucide-react";
import { useEffect, useState } from "react";

import { APIError } from "../api/client";
import { DeskNotice } from "../ui/DeskNotice";
import { type CloakNotice, listNotices, markNoticesSeen } from "./api";
import styles from "./notices.module.css";

// Read after signing in, once a minute while the page is in view and whenever
// it comes back into view (TanStack Query, #271), as 家庭中心's hints are; a
// hidden page asks nothing.
const noticesClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnReconnect: false } } });
// Without a QueryClientProvider nothing mounts the client, and an unmounted
// client does not hear the page come back into view.
noticesClient.mount();
const POLL_MS = 60_000;
const SHOWN = 3;
// The most keys the device takes in one mark (MaxNoticeKeys in internal/cloak).
const SEEN_BATCH = 200;
const none: CloakNotice[] = [];

const off = (error: unknown) => error instanceof APIError && error.code === "cloak_unavailable";

export function CloakNotices({
  account,
  shared,
  onWake,
  onOpen,
}: {
  /** The signed-in account, whose cloak this is. */
  account: string;
  /** The screen is the family's (the local console). */
  shared: boolean;
  /** On the local console, subscribes to someone waking the screen; the desktop passes it in. */
  onWake?: (listener: () => void) => () => void;
  onOpen: () => void;
}) {
  // The key carries the account, so the next account signed in on this page
  // never sees what the last one was told.
  const key = ["cloak", account, "notices"] as const;
  const query = useQuery(
    {
      queryKey: key,
      queryFn: ({ signal }) => listNotices(signal),
      refetchInterval: (current) => (off(current.state.error) ? false : POLL_MS),
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: (current) => !off(current.state.error),
    },
    noticesClient,
  );
  const notices = off(query.error) ? none : (query.data ?? none);
  // Notices hidden on this page; the device has not been told.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => onWake?.(() => setHidden(new Set())), [onWake]);

  const showing = notices.filter((notice) => !hidden.has(notice.key));
  const hide = () => setHidden((current) => new Set([...current, ...showing.map((notice) => notice.key)]));
  const dismiss = () => {
    if (shared) {
      hide();
      return;
    }
    const keys = showing.map((notice) => notice.key);
    // A read on its way would bring the notices back before the device hears
    // they were told.
    void noticesClient.cancelQueries({ queryKey: key });
    noticesClient.setQueryData(key, (current?: CloakNotice[]) =>
      current?.filter((notice) => !keys.includes(notice.key)),
    );
    for (let start = 0; start < keys.length; start += SEEN_BATCH) {
      void markNoticesSeen(keys.slice(start, start + SEEN_BATCH)).catch(() => undefined);
    }
  };

  if (!showing.length) return null;
  const lines = shared ? [`斗篷里有 ${showing.length} 件事等你`] : summarize(showing);
  const shown = lines.slice(0, SHOWN);
  const more = lines.length - shown.length;
  return (
    <DeskNotice
      className={styles.cnNotice}
      label="隐形斗篷提醒"
      source="隐形斗篷"
      icon={<EyeOff />}
      lines={shown}
      more={more > 0 ? `另有 ${more} 件` : undefined}
      onOpen={onOpen}
      onDismiss={dismiss}
      onHide={hide}
    />
  );
}

// summarize says each thing in a line, in the member's words: VNAS's wording
// names its tools. A minor's carries the minor's name; the same line twice,
// such as two replies from one broker to judge, is said once.
export function summarize(notices: CloakNotice[]): string[] {
  const lines = notices.map((notice) => {
    const broker = notice.brokerName ?? "一家经纪商";
    const said = sentence(notice.kind, broker);
    return notice.mine || !notice.name ? said : `${said}（${notice.name}）`;
  });
  return [...new Set(lines)];
}

function sentence(kind: CloakNotice["kind"], broker: string): string {
  switch (kind) {
    case "mailbox":
      return "还没有填发信用的邮箱，删除信寄不出去";
    case "drop_start":
      return "可以开始加州 DROP 了";
    case "drop_submit":
      return "DROP 开始一周了，还没有提交";
    case "drop_check":
      return "该回 DROP 看各家经纪商的处理情况了";
    case "verify_link":
      return `${broker} 要你点邮件里的确认链接`;
    case "needs_info":
      return `${broker} 要补材料`;
    case "rejected":
      return `${broker} 拒绝了删除`;
    case "bounced":
      return `${broker} 的收信地址退信了`;
    case "resend":
      return `${broker} 换了收信地址，可以重寄了`;
    case "overdue":
      return `${broker} 过了答复期限还没回`;
    case "review":
      return `有 ${broker} 的回信要你判断真假`;
    case "broker_task":
      return `${broker} 不收邮件，要你去它的网页提交删除请求`;
    case "unconfirmed":
      return `给 ${broker} 的信可能已寄出，去你邮箱的“已发送”里看一眼`;
    case "mailbox_unreadable":
      return "读不了你的发信邮箱，经纪商的回信收不进来";
    default:
      // A device newer than this page may tell of a kind the page does not know.
      kind satisfies never;
      return `${broker} 有一件事等你`;
  }
}

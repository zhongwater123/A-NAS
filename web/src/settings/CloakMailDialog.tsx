import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Mail } from "lucide-react";
import { useState } from "react";

import { errorText } from "../api/errorMessages";
import { type CloakMail, type CloakMailText, readMail, readMailText } from "../cloak/api";
import { useLocalQueryClient } from "../ui/useLocalQueryClient";
import { Banner, IconTile, Modal, Row } from "./parts";
import styles from "./settings.module.css";

// MailDialog lists the letters the cloak sent for a profile and the replies it took, and shows
// one's words as plain text. A reply is the broker's writing: it is never rendered as a page and
// its links are not links here, so a confirmation link is opened from the member's own mailbox.
export function MailDialog({ profile, name, onClose }: { profile: string; name: string; onClose: () => void }) {
  const reading = useQuery(
    {
      queryKey: ["cloak-mail", profile],
      queryFn: ({ signal }) => readMail(profile, signal),
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
    useLocalQueryClient(),
  );
  const list = reading.data?.mail;
  const [open, setOpen] = useState<CloakMailText>();
  const [error, setError] = useState("");
  const show = async (mail: CloakMail) => {
    setError("");
    try {
      setOpen(await readMailText(profile, mail.id));
    } catch (caught) {
      setError(errorText(caught, "cloak"));
    }
  };
  const title = open ? mailTitle(open) : `${name} 的往来邮件`;
  return (
    <Modal title={title} icon={<IconTile tone="accent" icon={Mail} size="lg" />} onClose={onClose}>
      {/* Anyone can write a reply, and its words are the member's: VNAS neither reads them nor
          acts here, and no picture of the page shows them. */}
      <div className={styles.setDialogForm} data-vnas-private="隐形斗篷的往来邮件">
        {(error || reading.error) && <Banner tone="error">{error || errorText(reading.error, "cloak")}</Banner>}
        {open ? (
          <>
            <button type="button" className={styles.setBtn} onClick={() => setOpen(undefined)}>
              <ArrowLeft size={14} aria-hidden /> 返回列表
            </button>
            <Row
              label={<span data-picture-blank="">{open.subject || "（没有主题）"}</span>}
              detail={
                <span data-picture-blank="">{`${open.from}${open.to ? ` → ${open.to}` : ""} · ${when(open.at)}`}</span>
              }
            />
            {open.kind === "reply" &&
              (open.unverified ? (
                // Nothing showed it is the broker's: a forged one asks for a click or a card number.
                <Banner tone="warning">
                  这封信分不出是不是 {open.brokerName}{" "}
                  写的，可能是冒充的：先别点里面的链接，也别照它说的回信、补资料。照原样显示，看过后在 VNAS
                  里说你的判断。
                </Banner>
              ) : (
                <Banner tone="warning">
                  这是经纪商写的原文，照原样显示。里面的链接不能从这里点：要点确认链接，请到你自己的邮箱里打开这封信。
                </Banner>
              ))}
            {open.kept ? (
              <pre className={styles.setMailText} aria-label="邮件正文" data-picture-blank="">
                {open.text}
              </pre>
            ) : (
              <Banner tone="warning">这封回信太大，或者存的邮件已经占满了空间，只记了信头。原信在你的邮箱里。</Banner>
            )}
            {open.clipped && <p className={styles.setDisclosure}>太长了，只显示了前面一部分；全文在导出的账本里。</p>}
          </>
        ) : list === undefined ? (
          !error && !reading.error && <p className={styles.setDisclosure}>正在读…</p>
        ) : list.length === 0 ? (
          <p className={styles.setDisclosure}>还没有寄出的信，也没有收到回信。</p>
        ) : (
          list.map((mail) => (
            <Row
              key={mail.id}
              label={mailTitle(mail)}
              detail={
                <>
                  {mail.unverified && "分不出真假 · "}
                  <span data-picture-blank="">{mail.subject || "（没有主题）"}</span>
                  {` · ${when(mail.at)}`}
                </>
              }
            >
              <button type="button" className={styles.setBtn} onClick={() => void show(mail)}>
                看全文
              </button>
            </Row>
          ))
        )}
      </div>
    </Modal>
  );
}

function mailTitle(mail: CloakMail) {
  return mail.kind === "letter" ? `寄给 ${mail.brokerName} 的信` : `${mail.brokerName} 的回信`;
}

function when(at: string) {
  return new Date(at).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
}

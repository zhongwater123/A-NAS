import { useCallback, useEffect, useRef, useState } from "react";

import { APIError } from "../api/client";
import { relativeTime } from "../lib/time";
import {
  addWallMessage,
  approveJoin,
  deleteComment,
  type FamilyBaby,
  type FamilyComment,
  type FamilyMember,
  familyError,
  leaveFamily,
  listWall,
  rejectJoin,
  removeMember,
  requestKey,
  setGuardian,
  setRole,
} from "./api";
import { canDelete, useFamily } from "./context";
import styles from "./family.module.css";
import { ItemMenu, MemberFace, type MenuItem, useMemberName } from "./parts";

// Members is 家人 (亲友团): who asks to join, who is in the family, and the
// letters the family leaves for the baby to read when grown.
export function Members({ baby }: { baby: FamilyBaby }) {
  const family = useFamily();
  const nameOf = useMemberName();
  const { overview } = family;
  const run = async (work: () => Promise<unknown>, done?: string) => {
    try {
      await work();
      await family.reload();
      if (done) family.toast({ text: done, tone: "done" });
    } catch (caught) {
      if (caught instanceof APIError && (caught.code === "request_changed" || caught.code === "not_found"))
        await family.reload();
      family.toast({ text: familyError(caught), tone: "error" });
    }
  };

  const menu = (member: FamilyMember): MenuItem[] => {
    const name = nameOf(member.accountId, member.username).name;
    if (member.accountId === family.userId) {
      return [
        {
          label: "修改我的称呼",
          run: () =>
            void family
              .prompt({ title: "修改我的称呼", label: "你在家里是", value: member.role, maxLength: 8 })
              .then((role) => {
                if (role?.trim()) void run(() => setRole(role.trim()));
              }),
        },
        {
          label: "退出家庭",
          danger: true,
          run: () =>
            void family
              .confirm({
                title: "退出家庭？",
                message:
                  overview.members.length === 1 && overview.me.guardian
                    ? "你是最后一位在用的家长。退出前请确认已保存有效的家庭恢复码。家庭记录会保留。"
                    : "你添加的内容会留在频道里。之后可以再申请加入。",
                confirm: "退出",
                danger: true,
              })
              .then((ok) => ok && void run(leaveFamily)),
        },
      ];
    }
    if (!overview.me.guardian) return [];
    return [
      member.guardian
        ? { label: "改为亲友", run: () => void run(() => setGuardian(member.accountId, false), `${name}现在是亲友`) }
        : { label: "设为家长", run: () => void run(() => setGuardian(member.accountId, true), `${name}现在是家长`) },
      {
        label: "移出家庭",
        danger: true,
        run: () =>
          void family
            .confirm({
              title: `把${name}移出家庭？`,
              message: "TA 添加的照片、记录和留言都会保留。",
              confirm: "移出",
              danger: true,
            })
            .then((ok) => ok && void run(() => removeMember(member.accountId))),
      },
    ];
  };

  return (
    <div className={styles.fcMembers}>
      <header className={styles.fcBoardHead}>
        <div>
          <h2>家人</h2>
        </div>
      </header>

      {overview.requests.length > 0 && (
        <section className={styles.fcBoardSection}>
          <h3>申请加入</h3>
          <ul className={styles.fcRows}>
            {overview.requests.map((request) => (
              <li key={request.accountId}>
                <MemberFace accountId={request.accountId} username={request.username} className={styles.fcFace} />
                <span className={styles.fcRowMain}>
                  {nameOf(request.accountId, request.username).name}
                  <small>
                    想以“{request.role}”的身份加入 · {relativeTime(request.requestedAt)}
                  </small>
                </span>
                <button
                  type="button"
                  className={styles.fcSecondary}
                  onClick={() => void run(() => rejectJoin(request.accountId))}
                >
                  拒绝
                </button>
                <button
                  type="button"
                  className={styles.fcPrimary}
                  onClick={() =>
                    void run(() => approveJoin(request.accountId, request.revision), `${request.role}已加入家庭`)
                  }
                >
                  同意
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <ul className={styles.fcPeople} aria-label="家人">
        {overview.members.map((member) => {
          const who = nameOf(member.accountId, member.username);
          return (
            <li key={member.accountId}>
              <MemberFace accountId={member.accountId} username={member.username} className={styles.fcFaceLarge} />
              <strong>{member.role}</strong>
              <span className={styles.fcPeopleWho}>
                {who.name}
                {member.guardian && <em>家长</em>}
              </span>
              <div className={styles.fcPeopleMenu}>
                <ItemMenu label={`${who.name}的操作`} items={menu(member)} />
              </div>
            </li>
          );
        })}
      </ul>

      <Letters key={JSON.stringify([family.userId, baby.id])} baby={baby} />
    </div>
  );
}

// Losing read access is different from a disconnected read: no previous
// letters stay on screen when the service says the wall is inaccessible.
const wallUnavailable = (error: unknown) =>
  error instanceof APIError && (error.status === 401 || error.status === 403 || error.status === 404);

type WallRead = { state: "loading" | "ready" } | { state: "failed"; detail: string };

// Letters is the message wall: what the family writes to the baby, newest
// first, to read when grown.
function Letters({ baby }: { baby: FamilyBaby }) {
  const family = useFamily();
  const { toast } = family;
  const nameOf = useMemberName();
  const [messages, setMessages] = useState<FamilyComment[]>();
  const [next, setNext] = useState("");
  const [history, setHistory] = useState<WallRead>({ state: "loading" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [draft, setDraft] = useState({ text: "" });
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const mounted = useRef(false);
  const firstRead = useRef<AbortController | undefined>(undefined);
  const olderRead = useRef<AbortController | undefined>(undefined);
  const name = baby.nickname || baby.name;

  const failed = useCallback((error: unknown) => {
    if (wallUnavailable(error)) {
      setMessages(undefined);
      setNext("");
    }
    setHistory({ state: "failed", detail: familyError(error) });
  }, []);

  const readFirst = useCallback(() => {
    firstRead.current?.abort();
    const request = new AbortController();
    firstRead.current = request;
    void listWall(baby.id, "", request.signal).then(
      (page) => {
        if (request.signal.aborted) return;
        firstRead.current = undefined;
        setMessages(page.items);
        setNext(page.next ?? "");
        setHistory({ state: "ready" });
      },
      (error: unknown) => {
        if (request.signal.aborted) return;
        firstRead.current = undefined;
        failed(error);
      },
    );
  }, [baby.id, failed]);

  useEffect(() => {
    mounted.current = true;
    readFirst();
    return () => {
      mounted.current = false;
      firstRead.current?.abort();
      olderRead.current?.abort();
    };
  }, [readFirst]);

  const send = async () => {
    const submitted = draft;
    const value = submitted.text.trim();
    if (!value || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const message = await addWallMessage(baby.id, value, requestKey());
      if (!mounted.current) return;
      setMessages((current) => [message, ...(current ?? []).filter((item) => item.id !== message.id)]);
      // The user can already be writing another draft, even with the same text.
      setDraft((current) => (current === submitted ? { text: "" } : current));
      // A first page started before this receipt may not include the new letter.
      if (firstRead.current) readFirst();
    } catch (caught) {
      if (mounted.current) toast({ text: familyError(caught), tone: "error" });
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const remove = async (id: string) => {
    try {
      await deleteComment(id);
      if (!mounted.current) return;
      setMessages((current) => current?.filter((item) => item.id !== id));
      if (firstRead.current) readFirst();
    } catch (caught) {
      if (mounted.current) toast({ text: familyError(caught), tone: "error" });
    }
  };

  const readOlder = async () => {
    if (!next || olderRead.current) return;
    const request = new AbortController();
    olderRead.current = request;
    setLoadingMore(true);
    try {
      const page = await listWall(baby.id, next, request.signal);
      if (request.signal.aborted) return;
      setMessages((current) => [...(current ?? []), ...page.items]);
      setNext(page.next ?? "");
    } catch (caught) {
      if (request.signal.aborted) return;
      if (wallUnavailable(caught)) failed(caught);
      else toast({ text: familyError(caught), tone: "error" });
    } finally {
      if (!request.signal.aborted) {
        olderRead.current = undefined;
        setLoadingMore(false);
      }
    }
  };

  return (
    <section className={styles.fcBoardSection} aria-label="留言墙">
      <h3>留言墙</h3>
      <form
        className={styles.fcLetterForm}
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <textarea
          className={styles.fcTextarea}
          rows={3}
          maxLength={1000}
          placeholder={`给${name}留言`}
          value={draft.text}
          onChange={(event) => setDraft({ text: event.target.value })}
          aria-label="留言"
        />
        <button type="submit" className={styles.fcPrimary} disabled={!draft.text.trim() || busy}>
          留言
        </button>
      </form>
      {history.state === "loading" && <span className="loader small" role="status" aria-label="正在读取留言" />}
      {history.state === "failed" && (
        <div>
          <p className={styles.fcNote} role="alert">
            暂时无法读取留言：{history.detail}
          </p>
          <button
            type="button"
            className={styles.fcSecondary}
            onClick={() => {
              setHistory({ state: "loading" });
              readFirst();
            }}
          >
            重试读取留言
          </button>
        </div>
      )}
      {history.state === "ready" && messages?.length === 0 && <p className={styles.fcNote}>还没有留言。</p>}
      <ul className={styles.fcLetters}>
        {messages?.map((message) => {
          const who = nameOf(message.authorId, message.authorName);
          return (
            <li key={message.id}>
              <p>{message.text}</p>
              <footer>
                <MemberFace accountId={message.authorId} username={message.authorName} className={styles.fcFaceTiny} />
                <b>{who.role || who.name}</b>
                <span>{relativeTime(message.createdAt)}</span>
                <ItemMenu
                  label="留言操作"
                  items={
                    canDelete(family, message.authorId)
                      ? [
                          {
                            label: "删除留言",
                            danger: true,
                            run: () => void remove(message.id),
                          },
                        ]
                      : []
                  }
                />
              </footer>
            </li>
          );
        })}
      </ul>
      {next && (
        <button type="button" disabled={loadingMore} onClick={() => void readOlder()}>
          读取更早的留言
        </button>
      )}
    </section>
  );
}

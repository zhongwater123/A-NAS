import { APIError } from "../api/client";
import { relativeTime } from "../lib/time";
import {
  approveJoin,
  type FamilyBaby,
  type FamilyMember,
  familyError,
  leaveFamily,
  rejectJoin,
  removeMember,
  setGuardian,
  setRole,
} from "./api";
import { canDelete, useFamily } from "./context";
import styles from "./family.module.css";
import { ItemMenu, MemberFace, type MenuItem, useMemberName } from "./parts";
import { useWall } from "./useWall";

function useMemberAction() {
  const family = useFamily();
  return async (work: () => Promise<unknown>, done?: string) => {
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
}

// Join requests belong to the family, even before it has a baby channel.
export function JoinRequests() {
  const { overview } = useFamily();
  const nameOf = useMemberName();
  const run = useMemberAction();
  if (!overview.me.guardian || !overview.requests.length) return null;
  return (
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
  );
}

// Members is 家人 (亲友团): who asks to join, who is in the family, and the
// letters the family leaves for the baby to read when grown.
export function Members({ baby }: { baby: FamilyBaby }) {
  const family = useFamily();
  const nameOf = useMemberName();
  const { overview } = family;
  const run = useMemberAction();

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

      <JoinRequests />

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

// Letters is the message wall: what the family writes to the baby, newest
// first, to read when grown.
function Letters({ baby }: { baby: FamilyBaby }) {
  const family = useFamily();
  const nameOf = useMemberName();
  const name = baby.nickname || baby.name;
  const wall = useWall(family.userId, baby.id, (error) => family.toast({ text: familyError(error), tone: "error" }));

  return (
    <section className={styles.fcBoardSection}>
      <h3>留言墙</h3>
      <form
        className={styles.fcLetterForm}
        onSubmit={(event) => {
          event.preventDefault();
          wall.send();
        }}
      >
        <textarea
          className={styles.fcTextarea}
          rows={3}
          maxLength={1000}
          placeholder={`给${name}留言`}
          value={wall.draft}
          onChange={(event) => wall.edit(event.target.value)}
          aria-label="留言"
        />
        <button type="submit" className={styles.fcPrimary} disabled={wall.denied || !wall.draft.trim() || wall.sending}>
          留言
        </button>
      </form>
      {wall.reading && <span className="loader small" role="status" aria-label="正在读取留言" />}
      {wall.error && (
        <div className={styles.fcLettersFailed}>
          <p className={styles.fcNote} role="alert">
            暂时无法读取留言：{wall.error}
          </p>
          <button type="button" className={styles.fcSecondary} disabled={wall.fetching} onClick={wall.retry}>
            重试读取留言
          </button>
        </div>
      )}
      {wall.hasHistory && !wall.hasOlder && wall.messages.length === 0 && <p className={styles.fcNote}>还没有留言。</p>}
      <ul className={styles.fcLetters}>
        {wall.messages.map((message) => {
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
                            run: () => wall.remove(message.id),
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
      {wall.olderError && (
        <p className={styles.fcNote} role="alert">
          暂时无法读取更早的留言：{wall.olderError}
        </p>
      )}
      {wall.hasOlder && (
        <button type="button" disabled={wall.fetching} onClick={wall.readOlder}>
          读取更早的留言
        </button>
      )}
    </section>
  );
}

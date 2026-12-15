import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderLock, Images, KeyRound, type LucideIcon, Trash2, Undo2, UserCheck, UserPlus, UserX } from "lucide-react";
import { type FormEvent, useLayoutEffect, useRef, useState } from "react";

import { APIError } from "../api/client";
import type { DeletionChoice, User } from "../api.generated";
import {
  keepCanonicalUsername,
  passwordProblem,
  passwordRuleText,
  usernameProblem,
  usernameRuleText,
} from "../auth/accountRules";
import { calendarDate } from "../lib/time";
import { displayName, fullName } from "../people/people";
import type { Toast } from "../ui/feedback";
import { PasswordInput } from "./AccountSection";
import {
  cancelDeletion,
  createMember,
  disableMember,
  enableMember,
  listUsers,
  resetMember,
  scheduleDeletion,
  startViewing,
  type ViewingScope,
} from "./api";
import { roleLabel, statusLabel } from "./labels";
import {
  Avatar,
  Banner,
  Field,
  Group,
  IconTile,
  type MenuItem,
  Modal,
  messageOf,
  PageHeader,
  Pill,
  RowMenu,
  Segmented,
  useSettingsKit,
} from "./parts";
import styles from "./settings.module.css";

type UserDialog =
  | { kind: "create" }
  | { kind: "reset"; user: User }
  | { kind: "viewing"; user: User; scope: ViewingScope }
  | { kind: "disable"; user: User }
  | { kind: "enable"; user: User }
  | { kind: "delete"; user: User }
  | { kind: "cancelDeletion"; user: User };

// A deleted account waits this long, disabled and unchanged, before its data
// is removed (docs/specs/account-enable-and-delete.md).
const deletionDays = 30;

const userListKey = ["settings", "users"] as const;

type UserList = { items: User[]; complete: boolean };
type Receipt = { kind: "created"; user?: User } | { kind: "cancelledDeletion" | "scheduledDeletion"; user: User };
type Outcome = Pick<Toast, "text" | "tone"> & { receipt?: Receipt };

const unconfirmedCreateToast = {
  text: "收到服务回执，但未能核对成员是否已添加。请勿重复提交，可重新读取账号清单确认。",
  tone: "error",
} as const;

function applyReceipt(list: UserList | undefined, receipt: Receipt): UserList | undefined {
  if (receipt.kind === "created") {
    // A live list may already have this ID with more recent fields.
    const added = receipt.user;
    if (!added || list?.items.some((user) => user.id === added.id)) return list;
    return { complete: list?.complete ?? false, items: [...(list?.items ?? []), added] };
  }
  const before = receipt.user.deletion;
  if (!list || !before) return list;
  return {
    ...list,
    items: list.items.map((user) => {
      const pending = user.deletion;
      if (user.id !== receipt.user.id || user.username !== receipt.user.username) return user;
      if (receipt.kind === "scheduledDeletion") {
        return pending || user.status !== "disabled" ? user : { ...user, deletion: before };
      }
      // A mixed snapshot can still say active when the deletion was read
      // after the status. Cancellation leaves this account disabled.
      if (
        (user.status !== "disabled" && user.status !== "active") ||
        !pending ||
        pending.started ||
        pending.dueAt !== before.dueAt ||
        pending.personalSpace !== before.personalSpace ||
        pending.library !== before.library
      )
        return user;
      return { ...user, status: "disabled", deletion: undefined };
    }),
  };
}

type Props = { currentUser: User; onChangeOwnPassword: () => void };

// UsersSection is Settings → 用户与权限, shown to administrators only.
export function UsersSection(props: Props) {
  return <UsersScope key={props.currentUser.id} {...props} />;
}

function UsersScope(props: Props) {
  // Like other settings queries, the list belongs to this visit, not the desktop.
  const [client] = useState(() => new QueryClient());
  return (
    <QueryClientProvider client={client}>
      <UsersPage {...props} />
    </QueryClientProvider>
  );
}

function UsersPage({ currentUser, onChangeOwnPassword }: Props) {
  const { toast } = useSettingsKit();
  const cache = useQueryClient();
  const [dialog, setDialog] = useState<UserDialog>();
  // A confirmed write can change rows, but only a completed read repairs a
  // failed refresh. TanStack's setQueryData would otherwise clear its error.
  const [readError, setReadError] = useState("");
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const members = useQuery({
    queryKey: userListKey,
    queryFn: async ({ signal }): Promise<UserList> => {
      try {
        const items = await listUsers(signal);
        if (new Set(items.map((user) => user.id)).size !== items.length) {
          throw new APIError(200, "malformed_response");
        }
        if (active.current && !signal.aborted) setReadError("");
        return { items, complete: true };
      } catch (caught) {
        if (active.current && !signal.aborted) setReadError(messageOf(caught));
        throw caught;
      }
    },
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    networkMode: "always",
    gcTime: 0,
  });
  const directory = members.data;
  const finish = async ({ text, tone, receipt }: Outcome) => {
    if (!active.current) return;
    setDialog(undefined);
    if (receipt) {
      // Stop a read that preceded the write before consulting the latest list.
      // The next server list is still authoritative.
      await cache.cancelQueries({ queryKey: userListKey, exact: true });
      if (!active.current) return;
    }
    const received = receipt?.user;
    const contradictsDirectory =
      receipt?.kind === "created" &&
      received &&
      cache.getQueryData<UserList>(userListKey)?.items.some((user) => {
        // A matching ID and username are the same account even if its other fields changed.
        const sameID = user.id === received.id;
        const sameUsername = user.username === received.username;
        return sameID !== sameUsername;
      });
    if (contradictsDirectory) {
      toast(unconfirmedCreateToast);
    } else {
      toast({ text, tone });
      if (receipt?.user) cache.setQueryData<UserList>(userListKey, (current) => applyReceipt(current, receipt));
    }
    await cache.invalidateQueries({ queryKey: userListKey, exact: true });
  };
  return (
    <>
      <PageHeader
        title="用户与权限"
        action={
          <button
            className={`${styles.setBtn} primary`}
            data-setting="add-member"
            onClick={() => setDialog({ kind: "create" })}
          >
            <UserPlus />
            添加成员
          </button>
        }
      />
      {readError && (
        <Banner tone="error">
          {readError}{" "}
          {directory?.complete !== false && (
            <button
              type="button"
              className={styles.setBtn}
              disabled={members.isFetching}
              onClick={() => void members.refetch()}
            >
              重新读取账号
            </button>
          )}
        </Banner>
      )}
      {directory && !directory.complete && (
        <Banner tone="warning">
          仅显示已确认添加的成员，完整账号清单尚未读取。{" "}
          <button
            type="button"
            className={styles.setBtn}
            disabled={members.isFetching}
            onClick={() => void members.refetch()}
          >
            重新读取账号
          </button>
        </Banner>
      )}
      {/* Administrators do not see members' personal spaces or private
          galleries. Read-only access from a member's menu needs a reason, is
          audited, notifies the member and ends after 24 hours; its dialog says so. */}
      <Group title="账号" aside={directory?.complete ? `${directory.items.length} 个` : undefined} anchor="members">
        {directory === undefined ? (
          members.isFetching ? (
            <div className={`${styles.setState} ${styles.compact}`}>
              <span className="loader" />
              <p>正在读取账号…</p>
            </div>
          ) : null
        ) : (
          sortUsers(directory.items, currentUser.id).map((user) => {
            const self = user.id === currentUser.id;
            return (
              <div className={`${styles.setRow} ${styles.userRow}`} key={user.id}>
                <Avatar who={user} />
                <div className={styles.setRowText}>
                  <span>
                    <strong>{displayName(user)}</strong>
                    {user.nickname && <span className={styles.setHandle}>{user.username}</span>}
                    {self && <Pill tone="accent">你</Pill>}
                  </span>
                  <small>
                    {roleLabel(user.role)}
                    {user.deletion ? (
                      <span className={`${styles.acctState} ${styles["status-deleting"] ?? ""}`}>
                        {deletionLabel(user.deletion)}
                      </span>
                    ) : (
                      user.status !== "active" && (
                        <span className={`${styles.acctState} ${styles[`status-${user.status}`] ?? ""}`}>
                          {statusLabel(user.status)}
                        </span>
                      )
                    )}
                  </small>
                </div>
                <div className={styles.setRowEnd}>
                  {directory.complete &&
                    (self ? (
                      <button className={styles.setBtn} onClick={onChangeOwnPassword}>
                        修改我的密码
                      </button>
                    ) : (
                      <RowMenu label={`${fullName(user)} 的更多操作`} items={menuOf(user, setDialog)} />
                    ))}
                </div>
              </div>
            );
          })
        )}
      </Group>
      {dialog && (
        <UserDialogView
          dialog={dialog}
          currentUserId={currentUser.id}
          onClose={() => setDialog(undefined)}
          onDone={(outcome) => void finish(outcome)}
        />
      )}
    </>
  );
}

// deletionLabel says where a deleted account stands.
function deletionLabel(deletion: NonNullable<User["deletion"]>): string {
  if (deletion.retrying) return "删除未完成，将自动重试";
  if (deletion.started) return "正在删除";
  return `待删除 · ${calendarDate(deletion.dueAt)}删除`;
}

// menuOf lists what an administrator may do to another account in its state.
function menuOf(user: User, open: (dialog: UserDialog) => void): MenuItem[] {
  const viewing: MenuItem[] = [
    { label: "查看个人空间…", icon: FolderLock, onSelect: () => open({ kind: "viewing", user, scope: "space" }) },
    { label: "查看私有图库…", icon: Images, onSelect: () => open({ kind: "viewing", user, scope: "library" }) },
  ];
  if (user.deletion?.started) return viewing.map((item) => (item === "separator" ? item : { ...item, disabled: true }));
  if (user.deletion) {
    return [
      ...viewing,
      "separator",
      { label: "撤销删除…", icon: Undo2, onSelect: () => open({ kind: "cancelDeletion", user }) },
    ];
  }
  const reset: MenuItem = { label: "重置密码…", icon: KeyRound, onSelect: () => open({ kind: "reset", user }) };
  if (user.status === "disabled") {
    return [
      reset,
      ...viewing,
      "separator",
      { label: "重新启用…", icon: UserCheck, onSelect: () => open({ kind: "enable", user }) },
      { label: "删除账号…", icon: Trash2, danger: true, onSelect: () => open({ kind: "delete", user }) },
    ];
  }
  return [
    reset,
    ...viewing,
    "separator",
    { label: "禁用账号…", icon: UserX, danger: true, onSelect: () => open({ kind: "disable", user }) },
  ];
}

const deletionChoices = [
  { value: "transfer", label: "转给我" },
  { value: "delete", label: "一并删除" },
] as const;

function UserDialogView({
  dialog,
  currentUserId,
  onClose,
  onDone,
}: {
  dialog: UserDialog;
  currentUserId: string;
  onClose: () => void;
  onDone: (outcome: Outcome) => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [personalSpace, setPersonalSpace] = useState<DeletionChoice>("transfer");
  const [library, setLibrary] = useState<DeletionChoice>("transfer");
  const [dueAt] = useState(() => Date.now() + deletionDays * 86_400_000);
  const run = async (action: () => Promise<string | Outcome>) => {
    setBusy(true);
    setError("");
    try {
      const result = await action();
      onDone(typeof result === "string" ? { text: result } : result);
    } catch (caught) {
      setError(messageOf(caught));
      setBusy(false);
    }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = (name: string) => String(data.get(name));
    const problem =
      dialog.kind === "create"
        ? (usernameProblem(value("username")) ?? passwordProblem(value("password")))
        : dialog.kind === "reset"
          ? passwordProblem(value("password"))
          : undefined;
    if (problem) {
      setError(problem);
      return;
    }
    if (dialog.kind === "create") {
      void run(async () => {
        const username = value("username");
        const member = await createMember(username, value("password")).catch((caught: unknown) => {
          // The generated check still knows the server sent 201 even if its
          // body did not provide a confirmed account row.
          if (caught instanceof APIError && caught.status === 201 && caught.code === "malformed_response") {
            return undefined;
          }
          throw caught;
        });
        if (
          !member ||
          !member.id.trim() ||
          member.id === currentUserId ||
          member.username !== username.trim().toLowerCase() ||
          member.role !== "member" ||
          member.status !== "active" ||
          member.deletion !== undefined
        ) {
          return { ...unconfirmedCreateToast, receipt: { kind: "created" } };
        }
        return { text: `已添加成员 ${member.username}。`, receipt: { kind: "created", user: member } };
      });
    } else if (dialog.kind === "reset") {
      void run(async () => {
        await resetMember(dialog.user.id, value("password"));
        return `已重置 ${fullName(dialog.user)} 的密码。对方下次登录时必须先设置新密码，SMB 共享在此之前保持停用。`;
      });
    } else if (dialog.kind === "viewing") {
      const { user, scope } = dialog;
      void run(async () => {
        await startViewing(user.id, value("password"), value("reason"), scope);
        return scope === "library"
          ? `已开启对 ${fullName(user)} 私有图库的只读查看，可在相册中选择“只读查看 · ${displayName(user)}”。`
          : `已开启对 ${fullName(user)} 个人空间的只读查看，可在文件管理中选择“只读查看 · ${displayName(user)}”。`;
      });
    } else if (dialog.kind === "enable") {
      void run(async () => {
        await enableMember(dialog.user.id);
        return `已重新启用 ${fullName(dialog.user)}。`;
      });
    } else if (dialog.kind === "delete") {
      void run(async () => {
        const deleted = await scheduleDeletion(dialog.user.id, value("password"), personalSpace, library).catch(
          (caught: unknown) => {
            if (caught instanceof APIError && caught.status === 200 && caught.code === "malformed_response")
              return undefined;
            throw caught;
          },
        );
        const plan = deleted?.deletion;
        if (
          !deleted ||
          deleted.id !== dialog.user.id ||
          deleted.username !== dialog.user.username ||
          deleted.role !== "member" ||
          deleted.status !== "disabled" ||
          !plan ||
          plan.started ||
          !Number.isFinite(Date.parse(plan.dueAt)) ||
          plan.personalSpace !== personalSpace ||
          plan.library !== library
        ) {
          return { text: "未能核对删除计划。请勿重复提交，可重新读取账号清单确认。", tone: "error" };
        }
        return {
          text: `${fullName(dialog.user)} 将于${calendarDate(plan.dueAt)}删除，在此之前可以撤销。`,
          receipt: { kind: "scheduledDeletion", user: deleted },
        };
      });
    } else if (dialog.kind === "cancelDeletion") {
      void run(async () => {
        await cancelDeletion(dialog.user.id);
        return {
          text: `已撤销删除 ${fullName(dialog.user)}，账号仍为禁用。`,
          receipt: { kind: "cancelledDeletion", user: dialog.user },
        };
      });
    } else {
      void run(async () => {
        await disableMember(dialog.user.id);
        return `已禁用 ${fullName(dialog.user)}。`;
      });
    }
  };
  const what = dialog.kind === "viewing" && dialog.scope === "library" ? "私有图库" : "个人空间";
  const content = {
    create: {
      title: "添加成员",
      label: "添加成员",
      icon: UserPlus,
      tone: "accent",
      description: "成员拥有自己的个人空间和私有图库，并可使用 Shared 共享空间。",
      submit: "创建成员",
      danger: false,
    },
    reset: dialog.kind === "reset" && {
      title: `重置 ${fullName(dialog.user)} 的密码`,
      label: `重置 ${fullName(dialog.user)} 的密码`,
      icon: KeyRound,
      tone: "warning",
      description: `重置后 ${displayName(dialog.user)} 下次登录必须先设置新密码，在此之前 SMB 共享保持停用。重置会写入审计，并一直显示在对方的“我的账号”中。`,
      submit: "确认重置",
      danger: false,
    },
    viewing: dialog.kind === "viewing" && {
      title: `只读查看 ${fullName(dialog.user)} 的${what}`,
      label: `查看 ${fullName(dialog.user)} 的${what}`,
      icon: what === "私有图库" ? Images : FolderLock,
      tone: "warning",
      description: `查看他人${what}会写入审计，并在 ${displayName(dialog.user)} 下次登录时通知对方。访问为只读，24 小时后自动结束。`,
      submit: "开始只读查看",
      danger: false,
    },
    disable: dialog.kind === "disable" && {
      title: `禁用 ${fullName(dialog.user)}？`,
      label: `禁用 ${fullName(dialog.user)}`,
      icon: UserX,
      tone: "danger",
      description: `${displayName(dialog.user)} 将无法登录网页和 SMB 共享，已建立的 SMB 连接会立即断开，发出的分享会撤销；个人空间中的文件不会被删除。之后可以重新启用。`,
      submit: "禁用账号",
      danger: true,
    },
    enable: dialog.kind === "enable" && {
      title: `重新启用 ${fullName(dialog.user)}？`,
      label: `重新启用 ${fullName(dialog.user)}`,
      icon: UserCheck,
      tone: "accent",
      description: `${displayName(dialog.user)} 可以用原来的密码登录网页和 SMB 共享，AI 助手随之恢复。禁用时撤销的分享不会恢复。`,
      submit: "重新启用",
      danger: false,
    },
    delete: dialog.kind === "delete" && {
      title: `删除 ${fullName(dialog.user)}？`,
      label: `删除 ${fullName(dialog.user)}`,
      icon: Trash2,
      tone: "danger",
      description: `账号保持禁用 ${deletionDays} 天，${calendarDate(dueAt)}彻底删除，在此之前可以撤销。到期后选了“转给我”的内容转入你的名下，其余数据删除，无法恢复；账号名之后可以重新使用。`,
      submit: "删除账号",
      danger: true,
    },
    cancelDeletion: dialog.kind === "cancelDeletion" && {
      title: `撤销删除 ${fullName(dialog.user)}？`,
      label: `撤销删除 ${fullName(dialog.user)}`,
      icon: Undo2,
      tone: "accent",
      description: "账号不再删除，仍为禁用，数据保持原样。之后可以重新启用。",
      submit: "撤销删除",
      danger: false,
    },
  }[dialog.kind] as {
    title: string;
    label: string;
    icon: LucideIcon;
    tone: string;
    description: string;
    submit: string;
    danger: boolean;
  };
  return (
    <Modal
      title={content.title}
      label={content.title}
      description={content.description}
      icon={<IconTile tone={content.tone} icon={content.icon} size="lg" />}
      busy={busy}
      onClose={onClose}
    >
      <form className={styles.setDialogForm} aria-label={content.label} autoComplete="off" onSubmit={submit}>
        {dialog.kind === "create" && (
          <>
            <Field label="账号" hint={usernameRuleText}>
              {/* Marked as the account name, so a browser files the password under the member, not the administrator. */}
              <input
                className={styles.setInput}
                name="username"
                required
                autoFocus
                autoComplete="username"
                onInput={keepCanonicalUsername}
                autoCapitalize="none"
                spellCheck={false}
              />
            </Field>
            <Field label="初始密码" hint={`${passwordRuleText}；成员可在“我的账号”中自行修改`}>
              <PasswordInput name="password" autoComplete="new-password" minLength={12} />
            </Field>
          </>
        )}
        {dialog.kind === "reset" && (
          <>
            {/* Names the member, so a browser does not take the new password for the administrator's own. */}
            <input type="text" name="username" autoComplete="username" value={dialog.user.username} readOnly hidden />
            <Field label="新密码" hint={passwordRuleText}>
              <PasswordInput name="password" autoComplete="new-password" minLength={12} autoFocus />
            </Field>
          </>
        )}
        {dialog.kind === "delete" && (
          <>
            <Field
              group
              label="个人空间"
              hint={
                personalSpace === "transfer"
                  ? `放进你个人空间的“${dialog.user.username} 的文件”文件夹`
                  : "连同回收站、快照一起删除"
              }
            >
              <Segmented label="个人空间" value={personalSpace} choices={deletionChoices} onChange={setPersonalSpace} />
            </Field>
            <Field
              group
              label="私有图库"
              hint={
                library === "transfer"
                  ? `放进你私有图库的“${dialog.user.username} 的照片”相册`
                  : "连同图库回收站一起删除"
              }
            >
              <Segmented label="私有图库" value={library} choices={deletionChoices} onChange={setLibrary} />
            </Field>
            <Field label="你的密码" hint="为确认是你本人操作">
              <PasswordInput name="password" autoComplete="current-password" />
            </Field>
          </>
        )}
        {dialog.kind === "viewing" && (
          <>
            <Field label="查看原因">
              <input
                className={styles.setInput}
                name="reason"
                maxLength={500}
                required
                autoFocus
                placeholder="例如：帮助找回误删的照片"
              />
            </Field>
            <Field label="你的密码" hint="为确认是你本人操作">
              <PasswordInput name="password" autoComplete="current-password" />
            </Field>
          </>
        )}
        {error && <Banner tone="error">{error}</Banner>}
        <footer>
          <button type="button" className={styles.setBtn} onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className={`${styles.setBtn} ${content.danger ? styles.danger : "primary"}`} disabled={busy}>
            {busy ? "正在处理…" : content.submit}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

// The signed-in account comes first, then administrators, then members by name.
function sortUsers(users: User[], selfID: string): User[] {
  const rank = (user: User) => (user.id === selfID ? 0 : user.role === "admin" ? 1 : 2);
  return [...users].sort(
    (left, right) => rank(left) - rank(right) || displayName(left).localeCompare(displayName(right), "zh-CN"),
  );
}

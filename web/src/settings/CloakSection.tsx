import { useQuery } from "@tanstack/react-query";
import { EyeOff, Mail, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";

import { errorText } from "../api/errorMessages";
import {
  type CloakBrokerTask,
  type CloakCase,
  type CloakMailbox,
  type CloakMailboxCheck,
  type CloakMailboxFields,
  type CloakProfile,
  type CloakStatus,
  checkMailbox,
  deleteMailbox,
  exportURL,
  providerOf,
  providers,
  readCloakStatus,
  readMailbox,
  type SMTPSecurity,
  saveMailbox,
} from "../cloak/api";
import { calendarDate } from "../lib/time";
import { useLocalQueryClient } from "../ui/useLocalQueryClient";
import { PasswordInput } from "./AccountSection";
import { DoneDialog, type DoneTarget, doneChoices } from "./CloakDoneDialog";
import { MailDialog } from "./CloakMailDialog";
import { ProfileDialog, type ProfileTarget } from "./CloakProfileDialog";
import { Banner, Field, Group, IconTile, Modal, PageHeader, Pill, Row, Segmented, type Tone } from "./parts";
import styles from "./settings.module.css";

const mailboxKey = ["cloak-mailbox"];
const onlyWhenAsked = { refetchOnWindowFocus: false, refetchOnReconnect: false };

// CloakSection is Settings → 隐形斗篷 (docs/architecture/cloak.md), for every member while the
// device has the cloak on: the member's own mailbox, which the deletion letters go from and the
// brokers' replies are read in, their profiles and where their cloak stands. Profiles are filled
// in here, never through VNAS, whose model is in the cloud; letters and DROP records change
// through VNAS, each on a card the member confirms.
export function CloakSection() {
  const cache = useLocalQueryClient();
  const reading = useQuery(
    { queryKey: ["cloak-status"], queryFn: ({ signal }) => readCloakStatus(signal), ...onlyWhenAsked },
    cache,
  );
  // undefined while reading; null while the device has the cloak off.
  const status: CloakStatus | null | undefined = reading.data;
  const mailboxReading = useQuery({ queryKey: mailboxKey, queryFn: () => readMailbox(), ...onlyWhenAsked }, cache);
  const mailbox: CloakMailbox | null | undefined = mailboxReading.data;
  const setMailbox = (next: CloakMailbox | null) => cache.setQueryData(mailboxKey, next);
  // A later reading that fails leaves what is shown.
  const unread = reading.isLoadingError ? reading.error : mailboxReading.isLoadingError ? mailboxReading.error : null;
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dialog, setDialog] = useState<"mailbox" | "delete" | null>(null);
  const [profileTarget, setProfileTarget] = useState<ProfileTarget>();
  const [doneTarget, setDoneTarget] = useState<DoneTarget>();
  const [mailOf, setMailOf] = useState<CloakProfile>();
  const [check, setCheck] = useState<CloakMailboxCheck>();
  const [checking, setChecking] = useState(false);

  const runCheck = async () => {
    setChecking(true);
    setCheck(undefined);
    setError("");
    try {
      setCheck(await checkMailbox());
    } catch (caught) {
      setError(errorText(caught, "cloak"));
    } finally {
      setChecking(false);
    }
  };
  const refresh = () => void reading.refetch();

  if (status === null)
    return (
      <>
        <PageHeader title="隐形斗篷" />
        <Group>
          <Row label="这台 NAS 没有打开隐形斗篷" />
        </Group>
      </>
    );
  return (
    <>
      <PageHeader title="隐形斗篷" />
      {unread && <Banner tone="error">{errorText(unread, "cloak")}</Banner>}
      {error && (
        <Banner tone="error" onClose={() => setError("")}>
          {error}
        </Banner>
      )}
      {notice && (
        <Banner tone="success" onClose={() => setNotice("")}>
          {notice}
        </Banner>
      )}
      <Group>
        <Row
          icon={<IconTile tone="accent" icon={EyeOff} />}
          label="替你和你代管的孩子，向美国的数据经纪商要求删除资料"
          detail="只走法定通道：加州居民走州政府的 DROP，其他州从你的邮箱寄删除信。档案在这里填，存在这台 NAS 上，不经过 VNAS。寄信、记 DROP 在 VNAS 里说，每一步都要你在卡片上确认；对 VNAS 说的话会发到云端的模型。"
        />
      </Group>
      {/* The mailbox and what waits (which can quote the mail server) are the member's to read;
          VNAS has its own reading of the state, without them (internal/cloakapi/assistant.go). */}
      <Group title="发信邮箱" anchor="cloak-mailbox" vnasPrivate="隐形斗篷的发信邮箱">
        <Row
          label={
            <>
              {mailbox ? <span data-picture-blank="">{mailbox.address}</span> : "还没有填写"}
              {mailbox !== undefined && (
                <Pill tone={mailbox ? "success" : "neutral"}>{mailbox ? "已填写" : "未填写"}</Pill>
              )}
            </>
          }
          detail={
            mailbox ? (
              <span data-picture-blank="">
                {`${mailbox.displayName ? `经纪商看到的发件人：${mailbox.displayName} · ` : ""}${mailbox.smtpHost}`}
              </span>
            ) : (
              "删除信从你自己的邮箱发出；经纪商的回信也只在这里读，只读，不标已读。"
            )
          }
        >
          {mailbox && (
            <>
              <button type="button" className={`${styles.setBtn} ${styles.danger}`} onClick={() => setDialog("delete")}>
                删除
              </button>
              <button type="button" className={styles.setBtn} disabled={checking} onClick={() => void runCheck()}>
                {checking ? "正在检查…" : "检查"}
              </button>
            </>
          )}
          <button
            type="button"
            className={`${styles.setBtn} ${mailbox ? "" : "primary"}`}
            disabled={mailbox === undefined}
            onClick={() => setDialog("mailbox")}
          >
            {mailbox ? "修改" : "填写"}
          </button>
        </Row>
        {check && (
          <>
            <CheckRow label="寄信（SMTP）" result={check.smtp} />
            <CheckRow label="收信（IMAP）" result={check.imap} />
          </>
        )}
      </Group>
      {status && status.todo.length > 0 && (
        <Group title="等你做的事" anchor="cloak-todo" vnasPrivate="隐形斗篷里等你做的事">
          {status.todo.map((item, index) => (
            // One about no broker is about the mailbox, and can hold its address and server's words.
            <Row
              key={index}
              label={item.broker ? item.what : <span data-picture-blank="">{item.what}</span>}
              detail={item.name}
            >
              {item.url && <BrokerLink url={item.url} />}
            </Row>
          ))}
        </Group>
      )}
      {status?.profiles.map((profile) => (
        <ProfileGroup
          key={profile.id}
          profile={profile}
          onEdit={() => setProfileTarget({ id: profile.id, minor: profile.minor })}
          onDone={setDoneTarget}
          onMail={() => setMailOf(profile)}
        />
      ))}
      {status && (
        <Group title="档案" anchor="cloak-profiles">
          {!status.profiles.some((profile) => profile.mine) && (
            <Row
              label="还没有你自己的档案"
              detail="填姓名和现在住的州就够了。档案存在这台 NAS 上，不经过 VNAS；保存时要读过并勾选同意。"
            >
              <button
                type="button"
                className={`${styles.setBtn} primary`}
                onClick={() => setProfileTarget({ who: "self" })}
              >
                填写
              </button>
            </Row>
          )}
          {status.childNote ? (
            <Row label="孩子的档案暂不新建" detail={status.childNote} />
          ) : (
            <Row label="你代管的未成年孩子" detail="孩子的档案由父母或监护人填，信以监护人的名义寄。">
              <button type="button" className={styles.setBtn} onClick={() => setProfileTarget({ who: "child" })}>
                添加
              </button>
            </Row>
          )}
        </Group>
      )}
      {status && <p className={styles.setDisclosure}>{status.note}</p>}
      {dialog === "mailbox" && (
        <MailboxDialog
          mailbox={mailbox ?? null}
          onClose={() => setDialog(null)}
          onSaved={(next) => {
            setMailbox(next);
            setDialog(null);
            setNotice("已保存，并自动检查一次能不能登录。检查不寄任何信");
            refresh();
            void runCheck();
          }}
        />
      )}
      {profileTarget && (
        <ProfileDialog
          target={profileTarget}
          minors={!status?.childNote}
          onClose={() => setProfileTarget(undefined)}
          onSaved={(name) => {
            setProfileTarget(undefined);
            setNotice(`${name} 的档案已保存，同意已记进账本`);
            refresh();
          }}
        />
      )}
      {mailOf && <MailDialog profile={mailOf.id} name={mailOf.name} onClose={() => setMailOf(undefined)} />}
      {doneTarget && (
        <DoneDialog
          target={doneTarget}
          onClose={() => setDoneTarget(undefined)}
          onDone={(label) => {
            setDoneTarget(undefined);
            setNotice(`${doneTarget.brokerName}：${label}。已记进账本`);
            refresh();
          }}
        />
      )}
      {dialog === "delete" && (
        <DeleteDialog
          onClose={() => setDialog(null)}
          onDeleted={() => {
            setMailbox(null);
            setCheck(undefined);
            setDialog(null);
            setNotice("已删除。已寄出的信和账本都留着");
            refresh();
          }}
        />
      )}
    </>
  );
}

function CheckRow({ label, result }: { label: string; result: CloakMailboxCheck["smtp"] }) {
  return (
    <Row label={label} detail={result.problem && <span data-picture-blank="">{result.problem}</span>}>
      <Pill tone={result.ok ? "success" : "danger"}>{result.ok ? "能登录" : "不能登录"}</Pill>
    </Row>
  );
}

const day = (value?: string) => (value ? calendarDate(value) : undefined);

function caseTone(item: CloakCase): Tone {
  if (item.overdue || item.outcome === "bounced" || item.outcome === "rejected") return "warning";
  if (item.reviews > 0 || item.outcome === "verify_link" || item.outcome === "needs_info") return "accent";
  if (item.outcome === "deleted" || item.outcome === "no_data") return "success";
  return "neutral";
}

function ProfileGroup({
  profile,
  onEdit,
  onDone,
  onMail,
}: {
  profile: CloakProfile;
  onEdit: () => void;
  onDone: (target: DoneTarget) => void;
  onMail: () => void;
}) {
  const done = (broker: string, brokerName: string, choices: DoneTarget["choices"]) =>
    choices.length > 0 && (
      <button
        type="button"
        className={styles.setBtn}
        onClick={() => onDone({ profile: profile.id, broker, brokerName, choices })}
      >
        {choices[0] === "not_doing" ? "不再办了" : "我办完了"}
      </button>
    );
  const { channel } = profile;
  const title = `${profile.name}（${profile.stateName || profile.state}）`;
  return (
    <Group title={title} aside={profile.minor ? "你代管的孩子" : undefined}>
      <Row label="档案" detail="姓名、所在州，以及以后体检才用的曾用名、地址和电话">
        <button type="button" className={styles.setBtn} onClick={onEdit}>
          修改档案
        </button>
      </Row>
      <Row
        label={
          <>
            {channel.universal ? "自愿请求" : channel.law}
            {!channel.legalReview && <Pill outline>未经律师审阅</Pill>}
          </>
        }
        detail={channel.note}
      />
      {!profile.active && <Row label="已撤回同意" detail="不再以这个名义寄信，也不再提醒；账本留着。" />}
      {profile.drop && (
        <Row
          label="加州 DROP"
          detail={profile.drop.label}
          value={profile.drop.nextCheck ? `${day(profile.drop.nextCheck)} 回去看` : undefined}
        />
      )}
      {profile.dropNote && <Row label={profile.dropNote} />}
      {profile.ledgerNote && <Row label="账本有几行读不出来" detail={profile.ledgerNote} />}
      <Row
        label="账本"
        detail="寄出的每封信、收到的每封回信，都可以在这里看；导出是一个压缩包，账本原文和信件原件都在里面"
      >
        <button type="button" className={styles.setBtn} onClick={onMail}>
          往来邮件
        </button>
        <a className={styles.setBtn} href={exportURL(profile.id)} download>
          导出账本
        </a>
      </Row>
      {profile.cases.map((item) => (
        <Row
          key={item.broker}
          label={item.brokerName || item.broker}
          detail={item.sentAt ? `${day(item.sentAt)} 寄出` : undefined}
        >
          <Pill tone={caseTone(item)}>{item.label}</Pill>
          {done(item.broker, item.brokerName || item.broker, doneChoices(item.outcome))}
        </Row>
      ))}
      {profile.tasks.map((task) => (
        <Row key={task.broker} label={task.brokerName} detail={`不收邮件，要你去它的${taskWords[task.channel]}提交`}>
          {task.url ? <BrokerLink url={task.url} /> : <Pill outline>去这家点一下</Pill>}
          {done(task.broker, task.brokerName, ["submitted_form", "not_doing"])}
        </Row>
      ))}
      {profile.active && profile.unsentBrokers > 0 && !channel.dropFirst && (
        <Row
          label={`还有 ${profile.unsentBrokers} 家没寄信`}
          detail="在 VNAS 里说“给这几家寄删除信”，每封信的全文都在卡片上。"
        />
      )}
    </Group>
  );
}

const taskWords: Record<CloakBrokerTask["channel"], string> = {
  form: "网页表单",
  portal: "隐私门户",
  phone: "客服电话",
};

// BrokerLink opens a broker's own request page; the cloak never fills it in.
function BrokerLink({ url }: { url: string }) {
  return (
    <a className={styles.setBtn} href={url} target="_blank" rel="noopener noreferrer">
      去这家点一下
    </a>
  );
}

const securityChoices: ReadonlyArray<{ value: SMTPSecurity; label: string }> = [
  { value: "tls", label: "TLS" },
  { value: "starttls", label: "STARTTLS" },
];

type ServerFields = Pick<
  CloakMailbox,
  "smtpHost" | "smtpPort" | "smtpSecurity" | "imapHost" | "imapPort" | "trustedAuthServId"
>;
type Servers = Required<ServerFields>;

const blankServers: Servers = {
  smtpHost: "",
  smtpPort: 465,
  smtpSecurity: "tls",
  imapHost: "",
  imapPort: 993,
  trustedAuthServId: "",
};

// serversOf takes the server fields of a preset or a saved mailbox; a saved
// mailbox leaves trustedAuthServId out when it is empty.
function serversOf(source: ServerFields): Servers {
  const { smtpHost, smtpPort, smtpSecurity, imapHost, imapPort, trustedAuthServId = "" } = source;
  return { smtpHost, smtpPort, smtpSecurity, imapHost, imapPort, trustedAuthServId };
}

function MailboxDialog({
  mailbox,
  onClose,
  onSaved,
}: {
  mailbox: CloakMailbox | null;
  onClose: () => void;
  onSaved: (mailbox: CloakMailbox) => void;
}) {
  const [provider, setProvider] = useState(mailbox ? providerOf(mailbox) : providers[0].id);
  const preset = providers.find((item) => item.id === provider);
  // 其他 starts from the member's own servers when their mailbox is already
  // one of those, else from nothing: a preset's trusted verification server
  // left behind would make every broker's reply look forged.
  const serversFor = (id: string): Servers => {
    const preset = providers.find((item) => item.id === id);
    if (preset) return serversOf(preset);
    return mailbox && providerOf(mailbox) === "other" ? serversOf(mailbox) : blankServers;
  };
  const [servers, setServers] = useState(() => (mailbox ? serversOf(mailbox) : serversFor(provider)));
  const [address, setAddress] = useState(mailbox?.address ?? "");
  const [username, setUsername] = useState(mailbox?.username ?? "");
  // A kept password goes only to the account it was given for: a new address, user name or
  // server asks for it again (internal/cloak/mail.go, sameAccount).
  const sameAccount =
    mailbox !== null &&
    address.trim().toLowerCase() === mailbox.address.toLowerCase() &&
    (username.trim() || address.trim()) === mailbox.username &&
    servers.smtpHost.toLowerCase() === mailbox.smtpHost.toLowerCase() &&
    servers.smtpPort === mailbox.smtpPort &&
    servers.smtpSecurity === mailbox.smtpSecurity &&
    servers.imapHost.toLowerCase() === mailbox.imapHost.toLowerCase() &&
    servers.imapPort === mailbox.imapPort;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pick = (id: string) => {
    setProvider(id);
    setServers(serversFor(id));
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim();
    const fields: CloakMailboxFields = {
      address: address.trim(),
      displayName: text("displayName"),
      username: username.trim() || address.trim(),
      ...servers,
    };
    const password = String(form.get("password") ?? "");
    if (password) fields.password = password;
    setBusy(true);
    setError("");
    try {
      onSaved(await saveMailbox(fields));
    } catch (caught) {
      setError(errorText(caught, "cloak"));
      setBusy(false);
    }
  };
  const title = mailbox ? "修改发信邮箱" : "填写发信邮箱";
  return (
    <Modal title={title} icon={<IconTile tone="accent" icon={Mail} size="lg" />} busy={busy} onClose={onClose}>
      <form
        className={styles.setDialogForm}
        aria-label={title}
        autoComplete="off"
        data-vnas-private="隐形斗篷的发信邮箱"
        onSubmit={submit}
      >
        <Field label="邮箱服务商" group>
          <Segmented
            label="邮箱服务商"
            value={provider}
            choices={[
              ...providers.map((item) => ({ value: item.id, label: item.label })),
              { value: "other", label: "其他" },
            ]}
            onChange={pick}
          />
        </Field>
        <Field label="邮箱地址" hint="信从这个地址寄出，经纪商也回信到这里">
          <input
            className={styles.setInput}
            data-picture-blank=""
            name="address"
            type="email"
            required
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            autoFocus
          />
        </Field>
        <Field label="发件人名字（可不填）" hint="经纪商会看到。不填就只显示邮箱地址">
          <input
            className={styles.setInput}
            data-picture-blank=""
            name="displayName"
            maxLength={200}
            defaultValue={mailbox?.displayName}
          />
        </Field>
        <Field
          label="应用专用密码"
          hint={`${preset?.passwordHint ?? "多数邮箱要专门生成的应用密码，而不是登录密码"}。${
            sameAccount
              ? "留空就不改。"
              : mailbox
                ? "换了邮箱地址、用户名或服务器，要重新填：旧密码不会发给新的服务器。"
                : ""
          }只存在这台 NAS 上，不经过 VNAS，保存后不再显示`}
        >
          <span data-picture-blank="">
            <PasswordInput name="password" autoComplete="off" required={!sameAccount} />
          </span>
        </Field>
        <details className={styles.setPackages} open={provider === "other"}>
          <summary>服务器设置</summary>
          <Field label="用户名" hint="不填就用邮箱地址">
            <input
              className={styles.setInput}
              data-picture-blank=""
              name="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </Field>
          <Field label="SMTP 服务器">
            <input
              className={styles.setInput}
              data-picture-blank=""
              required
              value={servers.smtpHost}
              onChange={(event) => setServers({ ...servers, smtpHost: event.target.value.trim() })}
            />
          </Field>
          <Field label="SMTP 端口">
            <input
              className={styles.setInput}
              data-picture-blank=""
              type="number"
              min={1}
              max={65535}
              required
              value={servers.smtpPort}
              onChange={(event) => setServers({ ...servers, smtpPort: Number(event.target.value) })}
            />
          </Field>
          <Field label="SMTP 加密" group>
            <Segmented
              label="SMTP 加密"
              value={servers.smtpSecurity}
              choices={securityChoices}
              onChange={(smtpSecurity) => setServers({ ...servers, smtpSecurity })}
            />
          </Field>
          <Field label="IMAP 服务器" hint="只用 TLS（通常是 993 端口）">
            <input
              className={styles.setInput}
              data-picture-blank=""
              required
              value={servers.imapHost}
              onChange={(event) => setServers({ ...servers, imapHost: event.target.value.trim() })}
            />
          </Field>
          <Field label="IMAP 端口">
            <input
              className={styles.setInput}
              data-picture-blank=""
              type="number"
              min={1}
              max={65535}
              required
              value={servers.imapPort}
              onChange={(event) => setServers({ ...servers, imapPort: Number(event.target.value) })}
            />
          </Field>
          <Field
            label="信任的验证服务器（可不填）"
            hint={
              servers.trustedAuthServId
                ? "邮件服务商写在 Authentication-Results 里的名字，Gmail 是 mx.google.com。只信它的判定"
                : "不填时不信任何“发件验证通过”：回信要引用原信才认，其余的等你看一眼。iCloud、Yahoo、Fastmail 的名字没有公开资料核实过，所以空着"
            }
          >
            <input
              className={styles.setInput}
              data-picture-blank=""
              value={servers.trustedAuthServId}
              onChange={(event) => setServers({ ...servers, trustedAuthServId: event.target.value.trim() })}
            />
          </Field>
        </details>
        {error && <Banner tone="error">{error}</Banner>}
        <footer>
          <button type="button" className={styles.setBtn} onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className={`${styles.setBtn} primary`} disabled={busy}>
            {busy ? "正在保存…" : "保存"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

function DeleteDialog({ onClose, onDeleted }: { onClose: () => void; onDeleted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const remove = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await deleteMailbox();
      onDeleted();
    } catch (caught) {
      setError(errorText(caught, "cloak"));
      setBusy(false);
    }
  };
  return (
    <Modal
      title="删除发信邮箱"
      description="删除后不能再寄删除信，也不再读经纪商的回信。已寄出的信和账本都留着。"
      icon={<IconTile tone="danger" icon={Trash2} size="lg" />}
      busy={busy}
      onClose={onClose}
    >
      <form className={styles.setDialogForm} aria-label="删除发信邮箱" onSubmit={remove}>
        {error && <Banner tone="error">{error}</Banner>}
        <footer>
          <button type="button" className={styles.setBtn} onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className={`${styles.setBtn} ${styles.danger}`} disabled={busy}>
            {busy ? "正在删除…" : "删除"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

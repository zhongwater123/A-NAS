// Client for /api/v1/cloak (internal/cloakapi): the member's own mailbox for the cloak's
// letters, a check of it that sends nothing, their profiles and where their cloak stands
// (docs/architecture/cloak.md), and the desktop's notices of what waits for them. Profiles are
// filled in here and go straight to the device, never through VNAS, whose model is in the cloud;
// letters and DROP records change through VNAS and its cards. The mailbox's password goes from
// this form to the device and is never read back.
import { APIError, call, client } from "../api/client";
import type {
  CloakAddress,
  CloakBrokerTask,
  CloakCase,
  CloakDone,
  CloakMail,
  CloakMailbox,
  CloakMailboxCheck,
  CloakMailboxFields,
  CloakMailText,
  CloakNotice,
  CloakProfile,
  CloakProfileEdit,
  CloakProfileFields,
  CloakSmtpSecurity,
  CloakStatus,
  CloakTodo,
} from "../api.generated";

export type {
  CloakAddress,
  CloakBrokerTask,
  CloakCase,
  CloakMail,
  CloakMailbox,
  CloakMailboxCheck,
  CloakMailboxFields,
  CloakMailText,
  CloakNotice,
  CloakProfile,
  CloakProfileEdit,
  CloakProfileFields,
  CloakStatus,
  CloakTodo,
};
export type SMTPSecurity = CloakSmtpSecurity;
export type CloakDoneWhat = CloakDone["what"];

// readCloakStatus is null while the device has the cloak off (ANAS_CLOAK_ENABLED), which
// answers cloak_unavailable.
export async function readCloakStatus(signal?: AbortSignal): Promise<CloakStatus | null> {
  try {
    return await call(client.GET("/api/v1/cloak/status", { signal }));
  } catch (error) {
    if (error instanceof APIError && error.code === "cloak_unavailable") return null;
    throw error;
  }
}

// readMailbox is null before the member sets one.
export async function readMailbox(): Promise<CloakMailbox | null> {
  try {
    return await call(client.GET("/api/v1/cloak/mailbox"));
  } catch (error) {
    if (error instanceof APIError && error.code === "cloak_mailbox_not_found") return null;
    throw error;
  }
}

// What waits for the member that the desktop has not told them yet, and telling the device it did
// (CloakNotices).
export const listNotices = async (signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/cloak/notices", { signal }))).items;
export const markNoticesSeen = (keys: string[]) => call(client.POST("/api/v1/cloak/notices/seen", { body: { keys } }));

export const saveMailbox = (fields: CloakMailboxFields) => call(client.PUT("/api/v1/cloak/mailbox", { body: fields }));
export const deleteMailbox = () => call(client.DELETE("/api/v1/cloak/mailbox"));
export const checkMailbox = () => call(client.POST("/api/v1/cloak/mailbox/check"));

// readProfile is one of the member's profiles in full, for their form.
export const readProfile = (id: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/cloak/profiles/{profileID}", { params: { path: { profileID: id } }, signal }));
// profileConsent is the consent the member agrees to by saving these fields.
export const profileConsent = async (fields: CloakProfileFields) =>
  (await call(client.POST("/api/v1/cloak/profile/consent", { body: fields }))).text;
// saveProfile keeps a profile with the consent the member read and ticked.
export const saveProfile = (fields: CloakProfileFields) => call(client.PUT("/api/v1/cloak/profile", { body: fields }));
// markDone records what the member did themselves about a broker of a profile: clicked its
// link, filed its form, sent its papers, or decided not to.
export const markDone = (profile: string, done: CloakDone) =>
  call(
    client.POST("/api/v1/cloak/profiles/{profileID}/done", { params: { path: { profileID: profile } }, body: done }),
  );

// readMail lists a profile's letters and replies, newest first; readMailText is one with its
// words, which for a reply are the broker's, to show as text.
export const readMail = (profile: string, signal?: AbortSignal) =>
  call(client.GET("/api/v1/cloak/profiles/{profileID}/mail", { params: { path: { profileID: profile } }, signal }));
export const readMailText = (profile: string, mail: string) =>
  call(
    client.GET("/api/v1/cloak/profiles/{profileID}/mail/{mailID}", {
      params: { path: { profileID: profile, mailID: mail } },
    }),
  );
// exportURL is where the browser downloads a profile's ledger as a ZIP.
export const exportURL = (profile: string) => `/api/v1/cloak/profiles/${encodeURIComponent(profile)}/export`;

// A provider's servers, filled in when the member picks it. Outlook and Hotmail take only
// OAuth for SMTP and IMAP now, which the cloak does not do.
export interface Provider {
  id: string;
  label: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: SMTPSecurity;
  imapHost: string;
  imapPort: number;
  trustedAuthServId: string;
  passwordHint: string;
}

// trustedAuthServId comes from public sources only. Gmail writes
// mx.google.com. No public source gives one fixed name for iCloud or
// Fastmail, and Yahoo writes the receiving host (atlas….yahoo.com), which
// changes; they stay empty, so a reply counts there only when it cites the
// letter (checked 2026-12-22).
export const providers: Provider[] = [
  {
    id: "gmail",
    label: "Gmail",
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpSecurity: "tls",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    trustedAuthServId: "mx.google.com",
    passwordHint: "开两步验证后，在 Google 账号的“应用专用密码”里生成",
  },
  {
    id: "icloud",
    label: "iCloud",
    smtpHost: "smtp.mail.me.com",
    smtpPort: 587,
    smtpSecurity: "starttls",
    imapHost: "imap.mail.me.com",
    imapPort: 993,
    trustedAuthServId: "",
    passwordHint: "在 Apple 账号的“App 专用密码”里生成",
  },
  {
    id: "yahoo",
    label: "Yahoo",
    smtpHost: "smtp.mail.yahoo.com",
    smtpPort: 465,
    smtpSecurity: "tls",
    imapHost: "imap.mail.yahoo.com",
    imapPort: 993,
    trustedAuthServId: "",
    passwordHint: "在 Yahoo 账号安全设置里生成应用密码",
  },
  {
    id: "fastmail",
    label: "Fastmail",
    smtpHost: "smtp.fastmail.com",
    smtpPort: 465,
    smtpSecurity: "tls",
    imapHost: "imap.fastmail.com",
    imapPort: 993,
    trustedAuthServId: "",
    passwordHint: "在 Fastmail 的“隐私与安全 → 应用密码”里生成",
  },
];

// providerOf names the provider whose servers a mailbox uses, or "other".
export const providerOf = (mailbox: Pick<CloakMailbox, "smtpHost" | "imapHost">) =>
  providers.find((provider) => provider.smtpHost === mailbox.smtpHost && provider.imapHost === mailbox.imapHost)?.id ??
  "other";

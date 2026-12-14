// Client for /api/v1/cloak (internal/cloakapi): the member's own mailbox for the cloak's
// letters, a check of it that sends nothing, and where their cloak stands
// (docs/architecture/cloak.md), and the desktop's notices of what waits for them. Profiles, letters and DROP records change only through VNAS
// and its cards; this page reads them. The mailbox's password goes from this form to the
// device and is never read back.
import { APIError, call, client } from "../api/client";
import type {
  CloakBrokerTask,
  CloakCase,
  CloakMailbox,
  CloakMailboxCheck,
  CloakMailboxFields,
  CloakNotice,
  CloakProfile,
  CloakSmtpSecurity,
  CloakStatus,
  CloakTodo,
} from "../api.generated";

export type {
  CloakBrokerTask,
  CloakCase,
  CloakMailbox,
  CloakMailboxCheck,
  CloakMailboxFields,
  CloakNotice,
  CloakProfile,
  CloakStatus,
  CloakTodo,
};
export type SMTPSecurity = CloakSmtpSecurity;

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

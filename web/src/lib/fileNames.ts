import { APIError } from "../api/client";

// The rules for names a user chooses, as internal/files/names.go enforces
// them: they must fit the file system and work over SMB on Windows and macOS.

export const nameTooLongText = "名称太长：最多 255 字节，约 85 个汉字";
export const nameNotPortableText =
  '名称不能包含 \\ / : * ? " < > | 或控制字符，不能以空格或句点结尾，也不能是 CON、NUL 等系统保留名';

const reserved = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((digit) => [`COM${digit}`, `LPT${digit}`]),
]);
const encoder = new TextEncoder();
let collator: Intl.Collator | undefined;

// compareNames orders names the way 文件管理 sorts them, and music and Docker
// sort theirs: Chinese by pinyin and ahead of Latin, numbers by value (第2集
// before 第10集), case ignored. The collator is made on first use: this module
// loads before sign-in, and making one takes about 10 ms.
export function compareNames(left: string, right: string): number {
  collator ??= new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
  return collator.compare(left, right);
}

// compareEntries orders a folder's listing as 文件管理 does by default:
// folders first, each part by name. The server orders names by code point.
export function compareEntries(left: { kind: string; name: string }, right: { kind: string; name: string }): number {
  return Number(right.kind === "directory") - Number(left.kind === "directory") || compareNames(left.name, right.name);
}

// nameProblem says what is wrong with a name before it is sent, or nothing.
export function nameProblem(name: string): string | undefined {
  if (!name.trim() || name === "." || name === "..") return "请输入名称";
  if (name.startsWith(".a-nas-")) return "以 .a-nas- 开头的名称留给 A-NAS 自己使用";
  if (encoder.encode(name).length > 255) return nameTooLongText;
  // oxlint-disable-next-line no-control-regex -- control characters are what it looks for
  if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(name) || /[ .]$/.test(name)) return nameNotPortableText;
  if (reserved.has(name.split(".")[0].trimEnd().toUpperCase())) return nameNotPortableText;
  return undefined;
}

// nameErrorText words the API's name errors.
export const nameErrors: Record<string, string> = {
  name_too_long: nameTooLongText,
  name_not_portable: nameNotPortableText,
  name_conflict: "这里已有同名项目（不区分大小写）",
};
export function nameErrorText(error: unknown): string | undefined {
  return error instanceof APIError && Object.hasOwn(nameErrors, error.code) ? nameErrors[error.code] : undefined;
}

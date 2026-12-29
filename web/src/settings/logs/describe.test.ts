import { describe, expect, it } from "vitest";

import type { ActivityEvent } from "./api";
import { dayLabel, describeActivity, describeGroup, groupActivity, logTime, originLabel, plainText } from "./describe";

const owner = { id: "user:owner", username: "owner" };
const alice = { id: "user:alice", username: "alice" };
const mom = { ...alice, nickname: "妈妈" };
const shared = { id: "space:shared", kind: "shared" } as const;
const ofAlice = { id: "space:alice", kind: "private", owner: alice } as const;

const event = (overrides: Partial<ActivityEvent>): ActivityEvent => ({
  id: "audit:1",
  occurredAt: "2026-10-12T06:00:00Z",
  category: "file",
  action: "file.uploaded",
  resourceType: "file",
  ...overrides,
});

const next = "1.0.1~rc.6+dev20261113.80+g4e842653a1b2";
const before = "1.0.1~rc.6+dev20261112.79+g83bb9db1c0de";

interface Row extends Partial<ActivityEvent> {
  // The administrator owner reads the log, unless viewer names someone else.
  viewer?: string;
  says: string;
  meta?: string[];
  tone?: string;
}

const rows: Row[] = [
  // Sign-ins, with where they came from.
  {
    action: "session.signed_in",
    actor: alice,
    detail: '{"via":"lan","address":"172.18.45.12"}',
    says: "alice 登录了",
    meta: ["局域网 · 172.18.45.12"],
  },
  { action: "session.signed_in", actor: alice, viewer: alice.id, says: "你 登录了" },
  {
    action: "session.sign_in_failed",
    actor: alice,
    detail: '{"via":"lan","address":"10.0.0.9","reason":"invalid_password"}',
    says: "alice 登录失败",
    meta: ["密码错误", "局域网 · 10.0.0.9"],
    tone: "warning",
  },
  {
    action: "session.sign_in_failed",
    detail: '{"via":"lan","username":"root","reason":"unknown_user"}',
    says: "有人尝试以 root 登录，失败",
    meta: ["账号不存在", "局域网"],
    tone: "warning",
  },
  // Accounts. The detail names a deleted account, which it outlives.
  { action: "user.enabled", actor: owner, subject: alice, says: "你 重新启用了 alice 的账号" },
  {
    action: "user.deletion_scheduled",
    actor: owner,
    detail: '{"username":"carol","personalSpace":"transfer","library":"delete"}',
    says: "你 删除了账号 carol",
    meta: ["个人空间转给管理员", "私有图库一并删除", "到期执行，此前可以撤销"],
    tone: "danger",
  },
  {
    action: "user.deleted",
    actor: owner,
    detail: '{"username":"carol"}',
    says: "账号 carol 已彻底删除",
    tone: "danger",
  },
  {
    action: "user.credential_reset",
    actor: owner,
    subject: alice,
    says: "你 重置了 alice 的密码",
    meta: ["对方下次登录时需要设置新密码"],
    tone: "warning",
  },
  { action: "user.created", actor: owner, subject: alice, detail: "member", says: "你 添加了成员 alice" },
  {
    action: "user.created",
    subject: owner,
    detail: "admin",
    viewer: alice.id,
    says: "设备初始化，创建了管理员 owner",
  },
  {
    action: "space.viewing_started",
    actor: owner,
    space: ofAlice,
    detail: '{"reason":"找回照片"}',
    viewer: alice.id,
    says: "owner 开始只读查看 你 的个人空间",
    meta: ["原因：找回照片"],
    tone: "warning",
  },
  {
    action: "space.viewing_started",
    actor: owner,
    space: { ...ofAlice, owner: mom },
    says: "你 开始只读查看 妈妈 的个人空间",
    tone: "warning",
  },
  // Nicknames. A rename keeps the account name beside the new nickname, which
  // could otherwise hide who chose it.
  { action: "session.signed_in", actor: mom, says: "妈妈 登录了" },
  {
    action: "user.nickname_changed",
    actor: mom,
    detail: '{"from":"","to":"妈妈"}',
    says: "alice 把昵称改为 妈妈",
    meta: ["原来显示账号名"],
  },
  {
    action: "user.nickname_changed",
    actor: mom,
    detail: '{"from":"小爱","to":"妈妈"}',
    viewer: mom.id,
    says: "你 把昵称改为 妈妈",
    meta: ["原昵称：小爱"],
  },
  {
    action: "user.nickname_changed",
    actor: alice,
    detail: '{"from":"小爱","to":""}',
    says: "alice 清除了昵称",
    meta: ["原昵称：小爱"],
  },
  { action: "user.avatar_changed", actor: mom, viewer: mom.id, says: "你 更换了头像" },
  // Files by name where the reader may see it, and only counted elsewhere.
  { actor: alice, detail: "家庭旅行.pdf", space: shared, says: "alice 上传了 家庭旅行.pdf", meta: ["共享空间"] },
  { actor: alice, redacted: true, space: ofAlice, says: "alice 在个人空间上传了 1 个文件" },
  {
    action: "file.purged.retention",
    system: true,
    redacted: true,
    space: ofAlice,
    says: "系统 在 alice 的个人空间清除了回收站中 1 个到期项目",
  },
  {
    actor: alice,
    detail: "行程单.xlsx (replaced)",
    space: shared,
    says: "alice 上传了 行程单.xlsx",
    meta: ["共享空间", "替换了同名文件"],
  },
  {
    action: "file.restored",
    actor: alice,
    detail: "计划.docx (replaced)",
    space: shared,
    says: "alice 从回收站恢复了 计划.docx",
    meta: ["共享空间", "替换了同名文件"],
  },
  {
    action: "photo.ai_label_hidden",
    actor: alice,
    detail: "cat",
    viewer: alice.id,
    says: "你 从 AI 聚合中移出了 1 张照片",
  },
  // Snapshots.
  {
    action: "snapshot.schedule_updated",
    actor: owner,
    detail: "weekly 03:30 weekday=1 keep=4",
    space: shared,
    says: "你 修改了定时快照",
    meta: ["共享空间", "每周一 03:30 · 保留最近 4 份"],
  },
  {
    action: "snapshot.schedule_updated",
    actor: owner,
    detail: "hourly 00:15 weekday=0 keep=24",
    says: "你 修改了定时快照",
    meta: ["每小时第 15 分 · 保留最近 24 份"],
  },
  {
    action: "snapshot.schedule_updated",
    actor: owner,
    detail: "disabled",
    says: "你 修改了定时快照",
    meta: ["已关闭定时快照"],
  },
  {
    action: "snapshot.expired",
    system: true,
    detail: "定时快照 2026-10-12 03:00",
    says: "系统 清理了到期的定时快照 定时快照 2026-10-12 03:00",
  },
  {
    action: "snapshot.missing",
    system: true,
    detail: "定时快照 2026-10-12 03:00",
    says: "系统 移除了数据卷上已不存在的快照 定时快照 2026-10-12 03:00",
  },
  {
    action: "snapshot.unrecorded",
    system: true,
    detail: "3",
    says: "系统 保留了 3 份 快照目录中没有记录的快照",
    meta: ["快照目录可能丢失过或从旧副本恢复过；这些快照仍在数据卷上，但无法在备份中心浏览"],
    tone: "warning",
  },
  {
    action: "snapshot.unfound",
    system: true,
    detail: "2",
    says: "系统 保留了 2 条 快照记录，数据卷上一份对应的快照都没有找到",
    meta: ["数据卷上的快照文件夹可能丢失或无法读取"],
    tone: "warning",
  },
  {
    action: "snapshot.folder_restored",
    actor: alice,
    detail: "snapshot:1",
    says: "alice 从快照恢复了 1 个文件夹",
  },
  // A family to-do by its title; a family record keeps its kind as the
  // detail, which is not a name to show.
  { action: "family.todo_added", actor: alice, detail: "交物业费", says: "alice 新建了待办 交物业费" },
  { action: "family.todo_snoozed", actor: alice, detail: "交物业费", says: "alice 推迟了待办 交物业费" },
  { action: "family.todo_done", actor: alice, detail: "交物业费", says: "alice 把待办 交物业费 标为已处理" },
  { action: "family.record_added", actor: alice, detail: "journal", says: "alice 添加了家庭记录" },
  // Storage plans, and an action this page does not know.
  {
    action: "storage.plan.failed",
    system: true,
    detail: "mkfs.btrfs failed",
    says: "系统 数据卷初始化失败",
    meta: ["mkfs.btrfs failed"],
    tone: "danger",
  },
  { action: "backup.started", actor: owner, says: "你 执行了 backup.started" },
  // System updates: who asked, and what the update service did.
  {
    action: "system.update.install",
    actor: alice,
    detail: JSON.stringify({ version: next }),
    says: "alice 开始安装 A-NAS 1.0.1-rc.6 开发版 4e842653",
  },
  {
    action: "system.update.install",
    system: true,
    detail: JSON.stringify({ version: next, by: "automatic" }),
    says: "系统 请求安装 A-NAS 1.0.1-rc.6 开发版 4e842653",
  },
  {
    action: "system.update.restart",
    actor: alice,
    detail: JSON.stringify({ version: next }),
    says: "alice 重启了设备以使用 A-NAS 1.0.1-rc.6 开发版 4e842653",
  },
  {
    action: "system.update.result.check-failed",
    system: true,
    detail: JSON.stringify({ by: "owner", problem: "candidate" }),
    says: "系统 检查系统更新失败",
    meta: ["无法读取候选版本", "由 owner 发起"],
    tone: "warning",
  },
  {
    action: "system.update.result.rolled-back",
    system: true,
    detail: JSON.stringify({ version: next, from: before, by: "automatic", problem: "check" }),
    says: "系统 安装 A-NAS 1.0.1-rc.6 开发版 4e842653 后检查没有通过，已回到 1.0.1-rc.6 开发版 83bb9db1",
    meta: ["安装后的检查没有通过", "自动"],
    tone: "warning",
  },
  {
    // The first install a device recorded started from no version.
    action: "system.update.result.updated",
    system: true,
    detail: JSON.stringify({ version: before, by: "owner" }),
    says: "系统 将 A-NAS 更新到 1.0.1-rc.6 开发版 83bb9db1",
    meta: ["由 owner 发起"],
    tone: "success",
  },
  {
    action: "system.update.settings",
    actor: owner,
    detail: '{"autoDownload":true,"autoInstall":true,"windowStart":"03:00","windowEnd":"05:00"}',
    says: "你 修改了系统更新设置",
    meta: ["自动下载", "自动安装 03:00–05:00"],
  },
];

it.each(rows)("says: $says", ({ viewer = owner.id, says, meta = [], tone, ...fields }) => {
  const described = describeActivity(event(fields), viewer);
  expect(plainText(described.parts)).toBe(says);
  expect(described.meta).toEqual(meta);
  expect(described.tone).toBe(tone);
});

it.each([
  { detail: '{"via":"local-console"}', origin: "本机屏幕" },
  { detail: '{"via":"loopback"}', origin: "本机回环（SSH 隧道或设备上的浏览器）" },
  { detail: '{"via":"internet","address":"198.51.100.7"}', origin: "外网 · 198.51.100.7" },
])("names the origin $origin", ({ detail, origin }) => {
  expect(originLabel(detail)).toBe(origin);
});

describe("grouping", () => {
  const at = (minutes: number) => new Date(Date.parse("2026-10-12T06:00:00Z") - minutes * 60_000).toISOString();

  it("merges a run of uploads by one account within minutes", () => {
    const uploads = ["c.jpg", "b.jpg", "a.jpg", "d.jpg"].map((detail, index) =>
      event({ id: `audit:${index}`, actor: alice, detail, occurredAt: at(index), space: shared }),
    );
    const groups = groupActivity([...uploads, event({ action: "session.signed_in", occurredAt: at(5) })]);
    expect(groups.map((group) => group.events.length)).toEqual([4, 1]);
    const described = describeGroup(groups[0], owner.id);
    expect(plainText(described.parts)).toBe("alice 上传了 4 个文件");
    expect(described.meta).toEqual(["共享空间", "c.jpg、b.jpg、a.jpg 等"]);
  });

  it("keeps runs apart across accounts, long pauses and spaces", () => {
    const groups = groupActivity([
      event({ id: "1", actor: alice, occurredAt: at(0) }),
      event({ id: "2", actor: owner, occurredAt: at(1) }),
      event({ id: "3", actor: owner, occurredAt: at(20) }),
      event({ id: "4", actor: owner, occurredAt: at(21), space: shared }),
    ]);
    expect(groups.map((group) => group.events.map((item) => item.id))).toEqual([["1"], ["2"], ["3"], ["4"]]);
  });
});

it("labels days relative to today", () => {
  const now = new Date(2026, 9, 12, 15, 0);
  expect(dayLabel(new Date(2026, 9, 12, 9, 0), now)).toBe("今天 · 10月12日 星期一");
  expect(dayLabel(new Date(2026, 9, 11, 9, 0), now)).toBe("昨天 · 10月11日 星期日");
  expect(dayLabel(new Date(2026, 9, 9, 9, 0), now)).toBe("10月9日 星期五");
  expect(dayLabel(new Date(2025, 9, 9, 9, 0), now)).toBe("2025年10月9日 星期四");
  // The service log gives the time to the millisecond.
  const line = new Date(2026, 9, 9, 22, 15, 30, 78).toISOString();
  expect(logTime(line, now)).toEqual({ day: "10-09", clock: "22:15:30.078" });
});

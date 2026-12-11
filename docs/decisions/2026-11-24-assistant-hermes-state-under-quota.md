# 助手目录写满时，Hermes 的状态怎样不被拖垮

状态：pending
更新时间：2026-12-03

## 问题

[ADR 0024](../adr/0024-run-a-sandboxed-hermes-agent-per-member.md) 给每个账号的 `assistant/<账号>` 子卷设 10 GiB 上限（Host Agent 还没设）。设上以后，助手在正常使用中把工作区写满，Hermes 会在下一次写 WAL 索引时被 SIGBUS 结束，成员的助手随之不可用（[调查](../investigations/2026-11-24-assistant-hermes-sigbus-at-quota.md)）。设上限之前要先选定怎样避开它；这是对 ADR 0024 的修订。

## 选项

各项的实验、代价与迁移细节见调查的“修复选项”。

- **把 `hermes/` 做成嵌套子卷，单独设上限（调查推荐）**：工作区写满时 Hermes 照常运行。Host Agent 多管一个子卷，实验 NAS 上已有的目录要迁移；ADR 0024 要写明 10 GiB 计的是哪部分。
- **托管配置设 `database.journal_mode: delete`**：实例不再崩溃，但写满期间对话照样记不下来，并失去 WAL 的并发读写。
- **把 Hermes 的状态放到系统盘**：与 ADR 0024“数据卷离线时不回退到系统盘”相反。

## 决定

待定。

## 关联

- [调查：助手目录写满配额时 Hermes 被 SIGBUS 结束](../investigations/2026-11-24-assistant-hermes-sigbus-at-quota.md)
- [AI 助手规格](../specs/ai-assistant.md)、[Hermes 运行环境研究](../research/hermes-agent-runtime.md#助手目录与配额)
- [#116](https://github.com/zhongwater123/A-NAS/issues/116)（在实验 NAS 上验证 simple quota）

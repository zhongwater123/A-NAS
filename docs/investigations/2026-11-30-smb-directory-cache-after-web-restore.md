# Web 恢复回收站文件后，已连接的 Windows SMB 会话仍读到旧目录

状态：fixed，待在实验 NAS 按实机手册复验
更新时间：2026-11-30

## 症状与影响

Web 恢复的文件可能长时间对已连接的 Windows SMB 会话不可见。实验 NAS 验收 [#9](https://github.com/zhongwater123/A-NAS/issues/9) 时，个人空间和 `Shared` 的双向读写、改名与两种删除顺序均走通。八份文件从 Web 恢复后均可在原路径下载，SHA-256 与删除前一致，Samba 日志没有 `purging`。已有 Windows SMB 会话只能读取其中两份，另外六份逐个打开均返回 `0x80070002`。

## 最小复现

1. 用同一成员账号登录 Web 和 Windows SMB。在 `Shared` 下通过 SMB 创建临时目录和四份内容可区分的小文件。保持 SMB 会话，列目录并读取文件。
2. Web 删除两份文件，SMB 删除另两份。恢复前在 Windows 尝试读取每组中的一份，另一份作对照。
3. 在 Web 回收站恢复四份文件。用已有 Windows 会话从原路径逐个读取。同时用同账号另建加密 SMB 3.1.1 会话读取同一路径并校验内容。
4. 在 Web 改临时目录的名称，再用原 Windows 会话从新路径读取。

## 观察事实

| 观察点 | 2026-11-30 实验 NAS 结果 |
| --- | --- |
| Web 恢复后 | 原目录四份文件均可下载，字节一致 |
| 原 Windows 会话，恢复后约 1、13、32 秒 | 四份均返回 `0x80070002`，包括删除后未查询过的两份 |
| 独立 SMB 3.1.1 会话，恢复后约 13 秒 | 仍在原路径读回四份原字节，原 Windows 会话紧接着查询仍失败 |
| Web 只改父目录名后 | 原 Windows 会话在新 UNC 路径读回四份原字节 |

本机 Windows 的目录缓存和文件不存在缓存默认分别是 10 秒和 5 秒。客户端在 SMB 3.1.1 协商时宣告目录租约能力后，实验 NAS 的应答从 `0x07` 增加了目录租约能力位 `0x20`，返回 `0x27`。 [微软的缓存参数](https://learn.microsoft.com/en-us/windows-server/administration/performance-tuning/role/file-server/) · [SMB 协商应答](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-smb2/63abf97c-0d09-47e2-88d6-6bfa552949a5)

## 根因

Samba 4.22 对独立服务默认开启 SMB3 目录租约。文件代理在 Linux 上改名，把文件移出回收站。这个操作绕过 Samba 的 SMB 请求路径，已有目录租约得不到失效，Windows 继续采用已删除时的目录视图。上游用服务器本地创建文件复现了这一机制。 [Samba 4.22 发布说明](https://www.samba.org/samba/history/samba-4.22.0.html) · [上游复现与 RFC](https://lists.samba.org/archive/samba-technical/2026-August/141008.html) · [维护者回复](https://lists.samba.org/archive/samba-technical/2026-August/141021.html)

## 修复与回归证据

- Host Agent 在生成的 Samba 全局配置中设置 `smb3 directory leases = no`。Windows 常规元数据缓存仍按客户端的期限过期，重复列目录时客户端可能发出更多 SMB 请求。已建立的连接保留协商时取得的租约，重新加载配置改不了它们，所以设置变化的那次升级由 Host Agent 重启 smbd（维护者 2026-12-03 选定），已连着的客户端断开一次后重连。上游让 smbd 为外部改动打破租约之后，可以重新打开目录租约。
- 在两套一次性的 Debian 13 Samba 4.22.11 容器中，用同一 Windows 11 客户端建立加密 SMB 会话。Windows 删除四份文件并列出空目录，容器内随后以该用户身份把文件从 Samba 回收站改名回原目录。在整个读回过程保持同一 Windows SMB 会话。唯一的 Samba 配置差异是目录租约开关。

| 目录租约 | 恢复后第一次读取 | 6 秒 | 12 秒 | 30 秒 | 改父目录名后 |
| --- | --- | --- | --- | --- | --- |
| `yes` | 0/4 | 0/4 | 0/4 | 0/4 | 4/4 |
| `no` | 0/4 | 0/4 | 4/4 | 4/4 | 4/4 |

复跑得到相同的 12 秒结果。关闭目录租约后，原路径读回的字节一致。同一 [Host Agent 回归断言](../../internal/hostops/linux/executor_test.go)在修复前失败、修复后通过。[systemd 系统测试](../../scripts/system-test.sh)使用 Debian 的 `testparm` 检查实际配置。

## 后续工作

在实验 NAS 按[实机手册](../runbooks/provision-v1.0.1-experimental-storage.md#功能验收)同时核对个人空间与 `Shared`。在每个空间用已有 Windows 会话观察 Web 恢复，等待该客户端常规 SMB 缓存过期后，仍用原 UNC 路径打开并核对 SHA-256。

## 关联

- 规格：[统一身份与文件授权](../specs/unified-identity-and-file-acl.md)
- 架构：[存储与文件](../architecture/storage-and-files.md)，[ADR 0008](../adr/0008-use-unified-linux-identities-and-filesystem-acls.md)
- 实现：[Samba 配置生成](../../internal/hostops/linux/executor.go)，[文件与回收站服务](../../internal/files/service.go)

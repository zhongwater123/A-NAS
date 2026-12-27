# 回收站的旧操作删除了后来才放入的内容

状态：open，已用临时数据复现，实际设备发生率未知
更新时间：2026-12-28

## 症状与影响

旧回收项的清理决定可能越过新内容的保留期。普通文件在打开回收站或后台维护时就可能消失。相册的旧任务可以删除刚重新进入回收站的照片，工作区的旧确认可以一并删除用户没有见过的新版本。

## 最小复现与观察事实

在主线 `044709354` 上使用 WSL 临时目录、真实 SQLite 和项目的文件系统实现。以下实验没有访问实验 NAS，也没有运行 Samba 客户端。

1. **普通文件**。把 `report` 改名到用户的回收目录，调用 `ListTrash` 登记。提前创建另一份同名文件，保证它的 inode 不同。把旧记录设为已过期，用 SQLite 触发器让清除操作在磁盘删除成功后、删除回收站行时失败。移除触发器，确认旧路径为空，再按 Samba 的目录布局移入新文件。打开回收站，3 次都读不到新文件。把空出的路径用作目录，运行 `ReconcileVisibleSpaces`，其中的新文件也消失。对照条件是旧文件仍在，此时 Samba 的 `recycle:versions` 会另取名字。
2. **相册**。导入一张 PNG，移入回收站，推进时钟 15 天。清理取出候选后暂停，恢复这张照片，再次移入回收站。继续旧清理，3 次都返回删除 1 项，尽管新的清理时间尚未到。清理持有的 `commitMu` 只排除了导入等路径，无法排除两次状态修改。
3. **共享工作区**。上传者看到回收站中的第 1 版。管理员恢复，用户保存第 2 版，管理员再次删除。用旧页面 ID 确认彻底删除，3 次都无法恢复第 2 版。另用产品 HTTP 接口从 2 版增加到 3 版，旧请求收到 204。仅恢复而未再次删除时，旧接口已能返回 404。每日清理在同一事务中按当前删除时间选择和删除，不受这个确认框问题影响。

## 根因与修复

文件路径、照片资产 ID 和工作区页面 ID 都能跨多次删除重复出现。永久删除需要核对当前对象和当初确认或到期的那一次删除。

- [文件服务](../../internal/files/service.go)在导入、恢复、手动清除和后台清理时核对回收项和磁盘内容。[排序](../../internal/files/ordering.go)让同一空间内的恢复与清除互相等待，取得执行权后再读记录。普通文件不用递归删除。旧路径已空时只清理旧记录。Web 独立容器内的文件夹继续整体保留。
- [相册](../../internal/photos/assets.go)在删除语句中核对删除时间、删除人和到期时间。后台跳过已变化的项，手动清空遇到变化则回滚。单项永久删除带上原始删除时间。清空前读取用户可清除的完整列表，服务按固定顺序从资产 ID 和删除时间计算列表版本，确认时核对这个版本。新入站的照片不会被旧批次删除。
- [共享工作区](../../internal/workspace/trash.go)在写锁和事务内核对删除时间与版本数。旧客户端缺少确认参数时，接口拒绝永久删除。新版遇到过期确认时刷新并请用户重新核对。

## 验证与边界

```sh
go test ./internal/files ./internal/photos ./internal/workspace ./internal/workspaceapi ./internal/httpapi -run 'Test(SambaRecycle|PurgeSkipsANewTrashPeriod|PurgePage|TheWorkspaceKeepsToTheContract|PhotoWriteErrorsFollowTheContract)'
cd web && npx vitest run src/photos/PhotosPanel.trash.test.tsx src/trash/TrashPanel.test.tsx src/workspace/WorkspacePanel.test.tsx
```

- [普通文件测试](../../internal/files/trash_reuse_test.go)覆盖旧 ID 清除、替换恢复、后台清理、inode 复用、同一文件在恢复提交前再次被回收，以及正常到期。[相册测试](../../internal/photos/trash_retention_test.go)还核对了恢复后的原件字节。[工作区测试](../../internal/workspace/trash_test.go)核对删除时间与版本数分别变化的情形。
- SMB 没有提供每次入站的独立编号。旧记录仍在，且路径、类型、inode、大小和修改时间全部相同时，文件服务无法从这些字段辨别两次操作。相同 inode 的文件也可能在回收后继续被写入。大小或修改时间变化时，在同一事务里换回收项 ID 并重新计时，保留文件条目 ID 和原目录，恢复后[媒体播放](../../internal/media/playback.go)仍可以按原 ID 打开。跨进程文件检查与删除也没有组成文件系统事务。
- 同一空间的目录索引只允许一个条目持有一个 inode。若空出的回收路径出现已有文件的硬链接，导入前再查一次原路径。原路径仍持有该 inode 或无法核实时，保留原条目，额外的链接留在磁盘上，暂不单列。
- 时间按接口原始精度传递。若时钟回拨并重复产生完全相同的时间和其他确认字段，时间本身不能区分两次删除。单独回滚整个数据库还会丢失回滚点之后的历史，不能靠当前记录推断后来的恢复操作。

## 关联

- [基础存储与共享](../specs/basic-storage-and-sharing.md)、[相册](../specs/photo-library.md)、[共享工作区](../specs/shared-workspace.md)
- [存储与文件架构](../architecture/storage-and-files.md)、[过期扫描改写回收站行](2026-10-21-stale-reconcile-scan-rewrote-trash-rows.md)、[快照保留策略变更](2026-10-28-snapshot-retention-policy-race.md)

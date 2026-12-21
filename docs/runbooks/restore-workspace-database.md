# 从每天的备份恢复共享工作区

状态：draft
更新时间：2026-12-15

## 目的

共享工作区的数据库 `workspace.db` 损坏，或一次误操作在版本与回收站里都挽回不了（例如回收站里的页面已被彻底删除）时，把它换回某一天的备份。成功后共享工作区窗口列出备份那天的页面与版本。

删掉的页面在回收站里 30 天内由上传者或管理员直接恢复，改坏的页面导出旧版本再上传，都不需要本手册（[规格](../specs/shared-workspace.md#页面与版本)）。

## 前提与风险

- 权限：NAS 上的 root。文件都由[脚本](../../scripts/restore-workspace.sh)以工作区账号 `a-nas-workspace` 移动，root 只停、启服务；脚本按[交给 root 执行的命令](README.md#交给-root-执行的命令)交付：开发者以 `anas-dev` 暂存为 `~anas-dev/restore-workspace-<提交>.sh`，用 `bash -n` 检查，给出提交号与 SHA-256。
- 目标：数据卷上的 `/srv/a-nas/data/workspace/`，属主 `a-nas-workspace`。备份在其中的 `backups/workspace-<UTC 日期>.db.gz`，每天一份，留最近 14 份。
- 空间：恢复出的库和换下的原库各占一份数据库的大小，直到最后删掉第 1 步的目录。脚本准备候选库前核对数据卷，留出每个写入方都留的保留空间（5%，至少 10 GiB）。
- 风险：备份之后保存的版本、上传的页面与改的名字全部丢失；恢复期间共享工作区不可用（`503 workspace_unavailable`），成员的 agent 调用同样失败。
- 停止条件：`a-nas-check` 报数据卷不在、只读或不是预期的那块；第 1 步失败；停服务后状态既非 `inactive` 也非 `failed`（服务还开着数据库时移走它，会丢掉正在写的内容）。
- 并行恢复：同一个工作区的切换或回滚正在执行时，另一条切换或回滚命令会直接报错，不移动文件。收到该错误时不要启动服务；先等正在执行的命令结束，再按它的输出核对数据库与回滚目录。这个锁不替代停服务检查，也不约束本脚本以外的写入。

## 步骤

1. 准备候选库，服务照常运行。先核对数据卷，选要回到的那天：
   ```sh
   a-nas-check
   ls -l /srv/a-nas/data/workspace/backups/
   ls -d /srv/a-nas/data/workspace/restore-*
   ```
   最后一行列出以前留下的目录。断电或强制结束会留下候选库，其中没有 `original` 的从没换上过，先以工作区账号删掉，它们和数据库一样大：`runuser -u a-nas-workspace -- rm -r -- <那个目录>`。日期是 UTC，恢复点是那天服务写备份的时刻，北京时间 08:00 前保存的内容算在前一天的备份之后。当天的备份还没出现时，等它写完再准备，两份大文件不同时写。然后放入并核对脚本，以工作区账号准备候选库（把日期换成所选的那天）。之后各步都在同一个 shell 中执行：`pipefail` 让带日志的命令以脚本自己的退出状态结束，而不是 `tee` 的。
   ```sh
   set -o pipefail; install -m 0644 /dev/null /tmp/a-nas-restore-workspace.log
   install -m 0700 ~anas-dev/'restore-workspace-<提交>.sh' /root/restore-workspace.sh
   printf '%s  /root/restore-workspace.sh\n' '<开发者给出的 SHA-256>' | sha256sum --check - &&
     runuser -u a-nas-workspace -- bash -s -- prepare 2026-11-26 < /root/restore-workspace.sh 2>&1 | tee -a /tmp/a-nas-restore-workspace.log
   ```
   - 预期：`sha256sum` 输出 `OK`，哈希不符时脚本不运行；脚本解压备份（测量空间和解压读同一份已打开的归档，期间换上的同名新备份不影响它），检查数据库完整性、页面表，以及服务能否打开它的结构版本（太旧或更新却没留下退回步骤的都拒绝），最后一行输出 `/srv/a-nas/data/workspace/restore-…`，下面写作 `<目录>`。
   - 完成标准：记下 `<目录>`。失败时脚本不留下任何文件，服务照常：按它的输出换一天的备份或腾出空间，不做下一步。

2. 停服务。
   ```sh
   systemctl stop anas-workspace.service
   systemctl is-active anas-workspace.service
   ```
   - 预期：输出 `inactive`（`failed` 也表示服务已不在运行）。
   - 完成标准：服务已停。输出别的（`active`、`deactivating`、`activating` 等）时它还开着或正要打开数据库：停止，不做下一步。

3. 换上候选库：
   ```sh
   runuser -u a-nas-workspace -- bash -s -- switch <目录> < /root/restore-workspace.sh 2>&1 | tee -a /tmp/a-nas-restore-workspace.log
   ```
   - 预期：`switched; the replaced files are in <目录>/original`。脚本把现在的 `workspace.db` 及其 `-wal`、`-shm` 移进 `<目录>/original`（现在的 `-wal` 与 `-shm` 不能留在原处：SQLite 会把它们写进恢复的数据库），再把候选库改名到原处，都在同一数据卷上。
   - 完成标准：输出如上。服务没停时脚本拒绝，什么都不动。移动中途失败时，只有脚本明确输出 `the files are back where they were`，才按第 4 步启动本次操作前在用的数据库；排查失败原因后可以重试。撤销不会覆盖已有文件。如果脚本报无法撤销、无法清理，或因中断没有明确结果，保持服务停止；保留工作区和准备目录，不要再切换、回滚或删除文件。只把工作区、`<目录>` 及其中 `original`、`restored` 子目录（若存在）的目录清单交给开发者核对。

4. 启动服务。
   ```sh
   systemctl start anas-workspace.service
   a-nas-check
   ```
   - 预期：服务 `active`；`a-nas-check` 不报共享工作区。
   - 完成标准：日志 `journalctl -u anas-workspace -n 20` 里没有打开数据库失败。

## 验证

- 在桌面打开共享工作区：页面列表与备份那天一致；打开一个页面，最新版本可以浏览、导出。
- 回收站里是备份那天回收站里的页面，删除日期不变，照常在删除 30 天后彻底删除。
- 成员的 agent 调用 `workspace_list_pages` 得到同样的列表；令牌在系统盘的 `control.db` 里，不受恢复影响。

## 回滚或恢复

- 已确认候选库换上，但结果不对，且 `<目录>/original/workspace.db` 仍在：按第 2 步停服务，再换回原库，然后按第 4 步启动并验证。
  ```sh
  runuser -u a-nas-workspace -- bash -s -- rollback <目录> < /root/restore-workspace.sh 2>&1 | tee -a /tmp/a-nas-restore-workspace.log
  ```
  预期 `rolled back; the restored files are in <目录>/restored`；确认后再启动。若回滚失败，按第 3 步区分已明确撤销与结果未明，不要直接启动服务。
- 若切换中断且候选库还在 `<目录>/workspace.db`，`rollback` 会拒绝，不移动文件。保持服务停止，并保留工作区及准备目录。只收集第 3 步所列的目录清单，交给开发者核对；不要重新执行切换或回滚。
- 如果换上备份前 `workspace.db` 已缺失，就没有原库可换回。`rollback` 会拒绝，不移动当前数据库或它的 `-wal`、`-shm`；若结果不对，保留当前文件并核对其他备份。
- 确认恢复无误、不再需要换回时，删掉 `<目录>`，它和原数据库一样大：`runuser -u a-nas-workspace -- rm -r -- <目录>`。

## 关联

- 规格：[共享工作区](../specs/shared-workspace.md)
- 技术设计：[共享工作区技术设计的“备份”](../architecture/shared-workspace.md#备份)
- 代码：`internal/workspace/backup.go`、`internal/sqlitedb/backup.go`、[`scripts/restore-workspace.sh`](../../scripts/restore-workspace.sh)
- 测试：[`scripts/test_restore_workspace.py`](../../scripts/test_restore_workspace.py)；[`internal/workspace/restore_test.go`](../../internal/workspace/restore_test.go) 用服务写出的备份运行脚本
- ADR：[0040](../adr/0040-let-members-agents-edit-shared-pages-through-agent-tokens.md)

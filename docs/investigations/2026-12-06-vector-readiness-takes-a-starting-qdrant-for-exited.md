# 向量索引的就绪脚本把启动中的 Qdrant 当成已退出

状态：fixed
更新时间：2026-12-06

## 症状与影响

- 正常的启动偶尔被判为失败：Qdrant 在运行，单元却在 5 秒后以 `Failed with result 'exit-code'` 结束，排队的连接随即再拉起一次实例，第二次成功。相册搜索与同步因此多等约 6 秒，`failed-starts` 记下一次失败。
- 实验 NAS 上 2026-11-15 至 12-06 的 279 次启动中有 1 次（12-02 11:34:28，`wait-ready.sh[1995425]`）。期间没有一条 `Main process exited`，Qdrant 一直在运行。
- 连续两次误判会让下一次启动清空索引，由相册服务从 Catalog 重建，尽管存储完好（[`start.sh`](../../deploy/qdrant/start.sh)）。负载越高越容易发生。
- CI 的系统测试偶发失败：损坏索引那一段要求恰好两次失败的启动，清空存储的第三次启动被误判时数到 3，`after two failed starts in a row` 失败。2026-12-03 在两个无关分支上各出现一次（运行 47059131880、47066192379）；两次运行的 journal 中各有 3 次误判，另外两次落在不计数的启动上，只多等了 5 秒。

## 最小复现

在 `anas-systemd:trixie`（systemd 257.13，与实验 NAS 相同）容器中，单元取 `anas-vectors@.service` 的全部沙箱设置与 `anas.slice`、`anas-vectors.slice`，主进程换成 `sleep`，`ExecStartPost` 在启动后立即用两种方式判断主进程是否还在：

| 条件 | 启动次数 | `kill -0` 失败（`Operation not permitted`） | 此时主进程在单元 cgroup 中 |
|---|---|---|---|
| 空闲，不带 slice | 300 | 0 | — |
| 4 核，`system.slice` 中 16 个忙循环，`anas.slice` 的 `CPUWeight=10` | 400 | 6 | 6 次都在 |

确定性的复现：`ExecStart=+…` 让主进程一直以 root 运行，`ExecStartPost` 仍以实例的动态用户运行。主进程一秒后打开 6334 端口。旧脚本 3 次启动都在第一次检查时报 `Qdrant exited before it accepted connections`，并以失败结束；新脚本 3 次都成功。系统测试中的 `the readiness check waits for a vector index it may not signal yet` 用的就是这个单元。

## 观察事实

- 两次失败运行的 journal（CI 产物 `system-test-logs`）中，误判的启动都是 `wait-ready.sh[N+1]` 先报主进程退出，`start.sh[N]` 随后照常输出 Qdrant 的启动日志；这次启动没有 `Main process exited`，5 秒后 `Control process exited, code=exited, status=1/FAILURE`。
- 实验 NAS 上那一次的日志与此相同。
- [`wait-ready.sh`](../../deploy/qdrant/wait-ready.sh) 用 `kill -0 "$MAINPID" 2>/dev/null` 判断主进程是否还在，错误输出被丢掉，权限不足与进程不存在无法区分。
- systemd 257 由 `systemd-executor` 以 root 布置沙箱，最后才切换到 `User=` 的身份并 exec 命令。`Type=simple` 在 fork 主进程后立即运行 `ExecStartPost`，两者的布置并行。

## 假设

| 假设 | 验证方法 | 结果 |
|---|---|---|
| `$MAINPID` 指向上一次启动已退出的主进程 | 上表空闲 300 次，以及连续两次失败后再正常启动的 80 轮（复刻损坏索引那一段） | 否定：都没有误判 |
| 主进程还没切换到实例的用户时，脚本无权向它发信号，`kill -0` 以 `EPERM` 失败 | 上表加 CPU 争用的 400 次；`ExecStart=+` 的确定性复现 | 证实：失败都是 `Operation not permitted`，主进程同时在单元 cgroup 中 |
| 只在负载下出现 | 空闲与争用两组对比；CI 失败运行中误判集中出现 | 证实：`anas.slice` 的 `CPUWeight=10` 在 CPU 紧张时让单元的进程长时间得不到 CPU，主进程的沙箱布置可能晚于就绪脚本的第一次检查 |

## 根因

`kill -0` 的失败有两种：进程不存在（`ESRCH`），或无权向它发信号（`EPERM`）。就绪脚本以实例的动态用户运行，而新 fork 的主进程在 `systemd-executor` 切换身份之前属于 root。脚本的第一次检查落在这段时间里时，`kill -0` 以 `EPERM` 失败，脚本把它读成主进程已退出，5 秒后报启动失败。

## 修复与回归证据

- 修复：[`wait-ready.sh`](../../deploy/qdrant/wait-ready.sh) 改为看 `$MAINPID` 是否还在本单元 cgroup 的 `cgroup.procs` 中。进程退出时离开 cgroup（cgroup v2 中僵尸进程不列在 `cgroup.procs`），与它属于哪个用户无关；`ProtectControlGroups=true` 只让 cgroup 文件系统只读。脚本读不到这个文件时报错并判启动失败，而不是静默退回旧的判断。
- 测试：
  - [系统测试](../../scripts/system-test.sh)新增 `the readiness check waits for a vector index it may not signal yet`：从装好的 `anas-vectors@.service` 生成一个主进程以 root 运行的单元，要求它启动成功。旧脚本下这条检查确定失败（见最小复现）。
  - 损坏索引一段的 `after two failed starts in a row` 不变，现在不再受负载影响。
  - 争用下 400 次启动中，cgroup 的判断没有一次把运行中的主进程当成已退出。

## 后续工作

- 部署后在实验 NAS 上核对：`journalctl -u 'anas-vectors@*'` 中每条 `Qdrant exited before it accepted connections` 之前都有同一次启动的 `Main process exited`（[验收手册](../runbooks/accept-features-on-experimental-nas.md#相册)）。
- 其他就绪脚本没有用 `kill -0` 看主进程；[`deploy/AGENTS.md`](../../deploy/AGENTS.md) 的就绪脚本规则改为看 cgroup。

## 关联

- 规格：不涉及
- ADR：[0028](../adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md)
- 架构：[向量索引](../architecture/vector-index.md)
- 调查：[就绪脚本让失败的启动与启动中的停止各等满超时](2026-11-25-readiness-scripts-wait-out-timeouts.md)（引入 `$MAINPID` 检查的修复）
- 运行手册：[在实验 NAS 上验收已部署的功能](../runbooks/accept-features-on-experimental-nas.md#相册)

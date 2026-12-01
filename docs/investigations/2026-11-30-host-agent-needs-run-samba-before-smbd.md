# smbd 没起来时 Host Agent 也起不来：沙箱要的 /run/samba 由 smbd 创建

状态：fixed
更新时间：2026-11-30

## 症状与影响

- 没接网线开机，或者 SMB 网卡迟迟拿不到 IPv4 地址时，Host Agent 不运行：每 2 秒重启一次，每次都在执行程序之前失败，日志为 `Failed to set up mount namespacing: /run/samba: No such file or directory`。
- Host Agent 是产品里唯一的特权进程。它不运行时，文件、终端、存储与账号等经它完成的功能都不可用；桌面照常显示，API 的健康接口照常返回 200，所以只看画面会以为开机正常。直到网卡有了地址、smbd 启动后，Host Agent 下一次重启才成功。
- [ADR 0031](../adr/0031-declare-host-dependencies-in-debian-packages.md) 决定 2 预期的是“没有网络时产品最多晚 20 秒可用”，SMB 以外的功能不受网络影响。
- 与架构无关。2026-11-18 在 RK3588 板上没接网线重启时出现，当时只在板上加了 tmpfiles 规则，记录在 [PR #563](https://github.com/zhongwater123/A-NAS/pull/563) 分支的调查 `docs/investigations/2026-11-18-rk3588-offline-host-agent-start.md` 中（[PR #715](https://github.com/zhongwater123/A-NAS/pull/715) 把它带进 main）；产品单元没有改。x86 的 Experimental NAS 上也没有创建 `/run/samba` 的 tmpfiles 规则（2026-11-30 只读核对），它平时接着网线、smbd 照常启动，所以没出现过。

## 最小复现

1. 系统测试镜像 `anas-systemd:trixie`（Debian 13、systemd 257、Samba `4.22.11+dfsg-0+deb13u1`，与 NAS 相同），在以 systemd 为 PID 1 的特权容器中。
2. 一个与 Host Agent 写法相同的单元：`After=smbd.service`、`Wants=smbd.service`、`ProtectSystem=strict`、`ReadWritePaths=/run/samba`。给 smbd 加一条失败的 `ExecStartPre`，代替等地址超时；停掉 smbd，删掉 `/run/samba`，相当于开机时空的 `/run`。
3. 启动这个单元：smbd 失败后它随即启动，又在执行程序之前失败，`Failed at step NAMESPACE spawning /bin/sleep: No such file or directory`，`status=226/NAMESPACE`。期望：照常运行。

产品单元上的同一过程见下面的系统测试。

## 观察事实

- Debian 13 的 Samba 编译时把锁目录与 PID 目录都定在 `/run/samba`（`smbd -b` 的 `LOCKDIR`、`PIDDIR`；`testparm -sv` 的 `lock directory`、`pid directory`）。`smbcontrol` 与 `smbstatus` 在这里与 smbd 通信、读会话表；Host Agent 用它们重新加载配置、列出与断开成员的 SMB 会话。
- 谁创建 `/run/samba`：
  - Debian 的 `smbd.service` 没有 `RuntimeDirectory=`，samba 的各个包也不带 tmpfiles 规则，`dpkg -S /run/samba` 没有结果；只有清除 `samba-common` 时，它的 `postrm` 删除这个目录。
  - smbd 启动时自己创建它。不在沙箱里时，`smbcontrol` 与 `smbstatus` 也会创建，`pdbedit` 与 `testparm` 不会。
  - smbd 停止与重启都不删除、不更换这个目录，inode 不变。
- 上游 Samba 的 [`packaging/systemd/README`](https://github.com/samba-team/samba/blob/master/packaging/systemd/README) 说明 `/run` 是 tmpfs，要求打包者把 `samba.conf.tmp`（`d /var/run/samba  755 root root`）装为 tmpfiles 规则，装好后运行一次 `systemd-tmpfiles --create`。Debian 没有安装它。
- `a-nas-generator` 给 smbd 生成的 `ExecStartPre` 最多等 20 秒，等 SMB 网卡的 IPv4 地址；等不到时这次启动失败，smbd 程序没有运行，目录也就没有创建（[调查](2026-11-04-smbd-starts-before-dhcp-address.md)）。
- Host Agent 的单元对 smbd 只写 `Wants=`，意图是 smbd 失败时照常启动；但 `ReadWritePaths=` 不带 `-` 地列出 `/run/samba`，systemd 建 mount namespace 时要求它存在。
- 为什么一直没发现：ADR 0031 写的“Host Agent 在第一次失败后启动”来自 2026-11-05 的实验，一个排在 smbd 之后、`Wants=` 它的单元在 smbd 第一次失败后启动；实验没有在空的 `/run` 上带着 Host Agent 的沙箱做。系统测试的同一段只停止再启动 smbd，此前运行过的 smbd 已建好 `/run/samba`，Host Agent 也一直在运行。
- 开机时先由 tmpfiles 建出目录：smbd 失败时单元照常运行；smbd 之后启动，单元的命名空间里 `smbcontrol smbd ping` 得到 `PONG`，`smbcontrol all reload-config` 退出码为 0；smbd 重启后仍然得到 `PONG`。
- Host Agent 的沙箱里 `/run` 是可写的，只有 `/` 等其余部分只读。容器中与 Experimental NAS 上（systemd 257.13，只读查看运行中 Host Agent 的 `mountinfo`）结果相同。逐行二分单元，来自 `ProtectKernelTunables=true`；只写 `ProtectSystem=strict` 的单元里 `/run` 只读。systemd 的文档没有写这一点，单元也没有声明它。
- 所以只把单元改成 `ReadWritePaths=-/run/samba`，今天也能修好：目录缺失时 systemd 跳过这一项，Host Agent 照常启动，它运行的 `smbcontrol` 自己建出 `/run/samba`，smbd 之后沿用。但这依赖上一条没有写明的行为。在 `/run` 只读的沙箱里（只写 `ProtectSystem=strict` 的单元），smbd 后来建出的 `/run/samba` 也只读，`smbcontrol smbd ping`、`smbcontrol all reload-config` 与 `smbstatus` 都报 `Unable to initialize messaging context!` 并失败，`touch` 得到 `Read-only file system`，直到单元重启。

以上实验于 2026-11-30 在共享开发服务器上的一次性容器中完成。

## 假设

| 假设 | 验证方法 | 结果 |
|---|---|---|
| `/run/samba` 不存在时，systemd 建不起 Host Agent 的沙箱 | 最小复现 | 证实 |
| 只在 ARM 板上出现 | 单元写法与架构无关；在 amd64 测试镜像中复现 | 否定 |
| 改成 `ReadWritePaths=-/run/samba` 就够了 | 目录缺失时启动单元，再启动 smbd，在单元的命名空间里运行 `smbcontrol`；在只有这一处改动的产品包上跑系统测试 | 只在今天的产品单元上成立，靠的是 `ProtectKernelTunables=true` 让 `/run` 可写；只写 `ProtectSystem=strict` 的单元上，Samba 命令全部失败，直到单元重启 |

## 根因

Host Agent 的沙箱要求 `/run/samba` 已经存在，而 Debian 上只有运行起来的 smbd 才创建它；`/run` 每次开机都是空的。smbd 等不到网卡地址就不运行，Host Agent 也跟着起不来，与单元的 `Wants=` 所表达的意图相反。

## 修复与回归证据

- 修复：
  - 照上游的做法，由 `a-nas` 包的 [`tmpfiles.d`](../../deploy/tmpfiles.d/a-nas.conf) 在开机时创建 `d /run/samba 0755 root root -`，属主与权限和 smbd 自己创建的相同。规则与需要它的 [Host Agent 单元](../../deploy/systemd/system/anas-host-agent.service)在同一个包里。这是主要的修复：目录开机就在，与 smbd 是否运行、systemd 怎样处理 `/run` 的其余部分都无关。
  - 单元改为 `ReadWritePaths=-/run/samba`：目录万一仍然缺失，Host Agent 也照常启动。
  - `make ops-check` 钉住这两行。
- 系统测试（[`scripts/system-test.sh`](../../scripts/system-test.sh) 中 smbd 等地址的一段）：停掉 Host Agent 与 smbd，删掉 `/run/samba`，像开机时一样运行 `systemd-tmpfiles --create`，再启动 Host Agent。
  - smbd 在没有地址的接口上失败并重试期间，Host Agent 启动并完成对账（日志 `data volume reconciled`）；
  - 接口有了地址、smbd 启动后，在 Host Agent 的 mount namespace 里 `smbcontrol smbd ping` 成功，即它的沙箱里的 `/run/samba` 是 smbd 正在用的、可写的那一个。
- 2026-11-30 在共享开发服务器上，对三种产品包跑了同一个系统测试：
  - 本修复：834 项全部通过。
  - main 的单元与 tmpfiles.d：只有第一项失败，日志中 6 次 `anas-host-agent.service: Failed to set up mount namespacing: /run/samba: No such file or directory`。smbd 启动、建出目录后，Host Agent 的下一次重启成功，所以第二项与后面各项照常通过。
  - 只加 `-`、没有 tmpfiles 规则：全部通过，原因见观察事实。
- 第二项在三种包上都通过。它核对的是产品要的结果，不区分这三种做法；tmpfiles 规则本身由 `make ops-check` 钉住。

## 后续工作

- RK3588 板上的 `/etc/tmpfiles.d/anas-rk3588-runtime.conf` 与产品规则重复，装上带这条规则的产品包后可以删去，由 [#712](https://github.com/zhongwater123/A-NAS/issues/712) 的板卡安装交付一并处理。
- 实机核对写在[验收手册](../runbooks/accept-features-on-experimental-nas.md#host-agent应用安装与-ffmpeg-worker)。

## 关联

- 规格：不涉及
- ADR：[0031](../adr/0031-declare-host-dependencies-in-debian-packages.md) 决定 2、[0034](../adr/0034-release-as-signed-debian-packages-and-update-devices-with-sysupdate.md)
- 运行手册：[在实验 NAS 上验收已部署的功能](../runbooks/accept-features-on-experimental-nas.md)
- 实现：[`deploy/tmpfiles.d/a-nas.conf`](../../deploy/tmpfiles.d/a-nas.conf)、[`deploy/systemd/system/anas-host-agent.service`](../../deploy/systemd/system/anas-host-agent.service)、[`Makefile`](../../Makefile) 的 `ops-check`
- 测试：[`scripts/system-test.sh`](../../scripts/system-test.sh)
- 相关调查：[重启后 smbd 早于 DHCP 地址启动](2026-11-04-smbd-starts-before-dhcp-address.md)

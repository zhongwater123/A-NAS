# 运行实验 NAS 本地控制台

状态：implemented, display and pointer verified; dedicated account verified on the Experimental NAS (2026-10-28); hardware video decoding verified on the Experimental NAS (2026-10-29); confinement and VT recovery pending
更新时间：2026-11-11

## 目的

让带直连屏幕、键盘和鼠标的 Experimental NAS 在启动后进入 A-NAS Web 桌面。Cage 只承载一个最大化 Chromium，浏览器只访问回环地址 `http://127.0.0.1:8080/?local-console=1`；查询标记只启用本地显示行为，产品服务和 Host Agent 的权限边界不变。

## 安全边界

- Kiosk 以 `a-nas` 软件包建立的专用系统账号 `a-nas-kiosk` 运行（[issue #174](https://github.com/zhongwater123/A-NAS/issues/174)），不以 root 运行 Chromium，也不使用 `--no-sandbox`。账号由 [`deploy/sysusers.d/a-nas-kiosk.conf`](../../deploy/sysusers.d/a-nas-kiosk.conf) 声明：没有口令和登录 shell，家目录是 `/nonexistent`，所以 SSH 无从登录，也放不进授权密钥；它不是暂存账号 `anas-dev`，写不了暂存区。单元把状态目录 `/var/lib/a-nas-kiosk` 当作 `HOME`，Chromium 的配置文件在其中的 `chromium/`。
- 启动程序来自 `a-nas` 软件包：`/usr/lib/a-nas/kiosk-launcher` 归 root 所有，随产品一起升级与回滚。
- Cage 通过 PAM 向 `systemd-logind` 注册真实本地会话，由 logind 授予活动 seat 的显示和输入设备访问；不要预先把 `a-nas-kiosk` 加入 `input` 或 `video` 组。
- Cage 已使用 `-s` 请求允许 VT 切换，但 Experimental NAS 的实体切换尚未成功，当前恢复路径仍是 SSH；Kiosk 不是登录界面，也不提供终端。
- 页面仍来自只监听 `127.0.0.1:8080` 的产品服务；直连屏幕不会扩大网络暴露面。
- 如果机器已经存在其他 display manager，停止配置并先决定唯一图形会话所有者。

## 前提

按[部署 A-NAS 软件包](deploy-a-nas-packages.md)安装 `a-nas`，第 6 步的命令中加上 `a-nas-console=<版本>`。`a-nas` 软件包：

- 建立账号 `a-nas-kiosk`（已有时保留，但它必须没有家目录与登录 shell，`a-nas-check` 核对这一点）；
- 带有启动程序 `/usr/lib/a-nas/kiosk-launcher` 与单元 `/usr/lib/systemd/system/anas-kiosk@.service`，单元不随软件包启用；
- 把 PAM 配置 `/etc/pam.d/a-nas-kiosk` 与 Chromium 策略 `/etc/chromium/policies/managed/a-nas.json` 链接到 `/usr/share/a-nas/` 中的文件（tmpfiles）；
- kiosk 正在运行时重启它。

与硬件相关的输出配置（Experimental NAS 已实机校准）不随软件包安装，由 root 写进本机设置 `/etc/a-nas/site.conf`，见[一次性安装](#一次性安装)。

屏保视频不在软件包中，见[屏保视频](#屏保视频)。

本地控制台用到的 Debian 软件包（cage、Chromium、中文字体、VA-API 驱动等）由 `a-nas-console` 包声明（[ADR 0031](../adr/0031-declare-host-dependencies-in-debian-packages.md)）；它依赖同一版本的 `a-nas-host`。安装后核对：

```bash
dpkg-query -W a-nas-host a-nas-console
systemctl status display-manager.service --no-pager || true
```

## 一次性安装

以下命令必须从 SSH 管理会话执行；不要在即将被接管的 `tty1` 本地 shell 中启动服务。在 `/etc/a-nas/site.conf` 中写入本机屏幕的三项（Experimental NAS 的值如下，其他硬件按实际输出填写）；`site.conf` 已有这三项时跳过 `printf` 一行：

```bash
printf '%s\n' ANAS_KIOSK_OUTPUT=DP-2 ANAS_KIOSK_TRANSFORM=90 ANAS_KIOSK_SCALE=1.5 >> /etc/a-nas/site.conf

systemctl set-default graphical.target
systemctl enable anas-kiosk@tty1.service
```

该单元只通过 `graphical.target.wants` 启动，不声明 `display-manager.service` 别名。Debian 13 的 systemd 会拒绝把显式模板实例别名为非模板单元，而该别名并不是 Kiosk 随 `graphical.target` 启动的必要条件。

系统级单元中的启动器路径固定为 `/usr/lib/a-nas/kiosk-launcher`。账号没有家目录，单元用 `StateDirectory=a-nas-kiosk` 建立 `/var/lib/a-nas-kiosk`（0700），并以 `Environment=HOME=%S/a-nas-kiosk` 把它交给 Cage 与 Chromium；启动器从 systemd 给的 `STATE_DIRECTORY` 取 Chromium 配置文件的位置。

本机屏幕已在 `DP-2` 的原生 `1536x2048@60.6Hz` 模式下实机校准为逆时针 `90` 度、缩放 `1.5`。这些硬件相关值位于 root 管理的 `/etc/a-nas/site.conf`，单元把它交给启动器；启动器会先校验配置，再在 Chromium 启动前原子应用 transform 和 scale。其他硬件不得直接复用 connector 名称。

保持 SSH 恢复会话后，首次验证可执行：

```bash
systemctl start anas-kiosk@tty1.service
systemctl status anas-kiosk@tty1.service --no-pager
journalctl -u anas-kiosk@tty1.service -b --no-pager -n 100
```

服务与 `getty@tty1` 冲突并接管该虚拟终端。启动器最多等待产品 `/healthz` 30 秒；产品尚未就绪时退出，由 systemd 自动重试，而不是把 Chromium 错误页留在屏幕上。

## 迁移到专用账号

Experimental NAS 已于 2026-10-28 完成本节的迁移；软件包的单元从一开始就以 `a-nas-kiosk` 运行。下面的步骤针对安装器的 release，留作记录，只有[迁移后的验证](#迁移后的验证)中的命令仍用于核对。

已部署的 NAS 上，kiosk 以暂存账号 `anas-dev` 运行，启动程序取自 `/home/anas-dev/apps/a-nas/current`，Chromium 配置文件在 `/home/anas-dev/.local/state/a-nas/chromium`。第一次安装含 [issue #174](https://github.com/zhongwater123/A-NAS/issues/174) 的 release 时，安装器把它换成 `a-nas-kiosk`。以下命令都从 SSH 管理会话以 root 执行。

### 迁移前

1. 记下当前状态，回滚时要用：

   ```bash
   readlink -f /opt/a-nas/current                              # 产品当前的 release
   readlink -f /home/anas-dev/apps/a-nas/current               # 旧 kiosk 的 release
   systemctl show -p User --value anas-kiosk@tty1.service      # anas-dev
   ```

2. 运行安装器之前，在本机屏幕上退出登录。本机会话不过期，它的令牌存在 `anas-dev` 名下的 Chromium 配置文件中，读得到这个账号的人就能用它。退出登录后产品服务作废这个会话，旧配置文件随之失去用处。新账号不沿用旧配置文件。

### 迁移

1. 按[实机配置手册](provision-v1.0.1-experimental-storage.md#安装系统服务)暂存并安装 release。安装器建立 `a-nas-kiosk`，把启动程序装进新 release，换上新的单元与 PAM 配置，再重启正在运行的 kiosk。kiosk 以空的配置文件启动，本机屏幕显示登录页。
2. 在本机屏幕上重新登录，再按[验收](#验收)第 1、2 项确认画面、字体与输入。

### 迁移后的验证

```bash
systemctl show -p User --value anas-kiosk@tty1.service      # a-nas-kiosk
ps -o user:20=,args= -C cage                                # a-nas-kiosk … /usr/lib/a-nas/kiosk-launcher
ps -o user:20= -C chromium | sort -u                        # 只有 a-nas-kiosk
getent passwd a-nas-kiosk                                   # 以 :/nonexistent:/usr/sbin/nologin 结尾
passwd -S a-nas-kiosk                                       # 第二列是 L：没有可用的口令
stat -c '%U %a %n' /var/lib/a-nas-kiosk /var/lib/a-nas-kiosk/chromium
! setpriv --reuid=a-nas-kiosk --regid=a-nas-kiosk --init-groups test -w /home/anas-dev/apps/a-nas
! ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new a-nas-kiosk@127.0.0.1 true
systemctl is-active "user@$(id -u a-nas-kiosk).service"     # active
systemd-analyze verify --recursive-errors=no anas-kiosk@tty1.service; echo "exit=$?"
```

- `ps` 默认把超过 8 个字符的用户名截成 `a-nas-k+`，所以用 `user:20` 指定列宽；
- 两个目录都属于 `a-nas-kiosk`，权限为 `700`；
- 带 `!` 的两行不输出任何内容，即命令失败：kiosk 账号写不了暂存目录，SSH 拒绝它登录；
- 本机会话还会启动这个账号的用户服务管理器 `user@<UID>.service`。账号没有家目录，它仍应为 `active`：2026-10-28 在 Debian 13 容器中试过，与有家目录的账号相同；
- `systemd-analyze verify` 的退出码为 0。`--recursive-errors=no` 只按本单元判断：它依赖的发行方单元打印的告警与迁移无关。

确认无误并至少重启过一次 kiosk 后，删除旧配置文件：

```bash
rm -r -- /home/anas-dev/.local/state/a-nas/chromium
```

`/home/anas-dev/apps/a-nas/current` 不再被 kiosk 使用，保留它：回滚到更早的 release 时仍要用到。

### 迁移失败时回滚

kiosk 起不来（黑屏、journal 中反复重启）时，只把 kiosk 换回旧账号，产品保持新 release：

```bash
journalctl -u anas-kiosk@tty1.service -b --no-pager -n 100  # 先留下原因
previous=<迁移前记下的旧 kiosk 的 release ID>
stage=/home/anas-dev/apps/a-nas/releases/$previous
install -o root -g root -m 0644 "$stage/anas-kiosk@.service" /etc/systemd/system/anas-kiosk@.service
install -o root -g root -m 0644 "$stage/a-nas-kiosk.pam" /etc/pam.d/a-nas-kiosk
readlink -f /home/anas-dev/apps/a-nas/current               # 应仍是 $stage
systemctl daemon-reload
systemctl restart anas-kiosk@tty1.service
systemctl show -p User --value anas-kiosk@tty1.service      # anas-dev
```

- 旧启动程序只打开 `http://127.0.0.1:8080/?local-console=1`，可以与新 release 的产品服务一起使用。
- 迁移前已在本机屏幕上退出登录，所以要重新登录。
- 下一次运行安装器又会装上新单元，因此先查明原因再安装。
- `a-nas-kiosk` 账号与 `/var/lib/a-nas-kiosk` 留着不影响旧 kiosk。

产品整体回滚到本变更之前的 release 时，旧 release 中没有 `kiosk-launcher`，要连同 kiosk 的单元一起恢复，见[实机配置手册的回滚](provision-v1.0.1-experimental-storage.md#回滚)。

## 屏保视频

屏保视频是系统盘上的长期媒体，不随 release 发布，升级和产品回滚都不改变正在播放的池（[ADR 0014](../adr/0014-keep-screensaver-videos-as-system-disk-media-outside-releases.md)）：

| 路径 | 内容 |
| --- | --- |
| `/var/lib/a-nas/screensavers/objects/<SHA-256>.mp4` | 每个视频只存一份，`root:a-nas 0640` |
| `/var/lib/a-nas/screensavers/pools/<池 ID>/` | 指向对象的 `screensaver-NNN.mp4` 硬链接与 `SHA256SUMS`，目录 `root:a-nas 0750` |
| `/var/lib/a-nas/screensavers/current` | 指向当前池的链接；产品服务的单元以 `ANAS_SCREENSAVER_DIRECTORY` 固定把它交给产品服务只读扫描 |
| `/home/anas-dev/apps/a-nas/screensavers/` | 暂存区：按哈希保存的视频与各池清单 `pools/<池 ID>.sums` |

Chromium 只取得匿名同源 URL，不直接访问宿主机路径或原文件名。池缺失不会阻止产品服务或 Kiosk 启动。

### 更换屏保视频

1. 在开发机暂存新池。脚本只上传 NAS 暂存区还没有的视频；早先随 release 暂存过的视频也可复用。上传中断后重跑时，已传完整且哈希吻合的暂存文件不重传，未传完整的文件重新上传。 若暂存区已有同哈希对象，但还留着未传完的待入库文件，重跑也会重传该文件。建档仍优先复核待入库文件。探查不改写待入库文件；并行上传同一对象仍可能互相影响。`-WhatIf` 只做本地校验并列出哈希，不联网：

   ```powershell
   .\scripts\deploy-media-pool.ps1 -Kind screensavers `
     -NasHost <NAS_HOST> `
     -Video @(
       "E:\SteamLibrary\steamapps\workshop\content\431960\3667411885\BMW M5.mp4",
       "E:\SteamLibrary\steamapps\workshop\content\431960\3556095996\Penguins.mp4",
       "E:\SteamLibrary\steamapps\workshop\content\431960\3666233105\1771036359365.mp4",
       "E:\SteamLibrary\steamapps\workshop\content\431960\3679705103\妄想天使直播.mp4",
       "E:\SteamLibrary\steamapps\workshop\content\431960\3743343692\ЭКСПОНАТ - MIA BOYKA (TikTok Homelander Edit) HARDSTYLE REMIX by MilWo - MilWo (1080p, h264) (1).mp4"
     )
   ```

   单个池最多 32 条，重复内容、非 MP4 或缺失文件会在联网前拒绝。脚本输出每个视频的 SHA-256 与池 ID。不得把 Steam Workshop 目录直接授予产品服务读取权限。屏保与[伙伴动画](install-companion-animations.md)共用这一套暂存、安装脚本，以 `-Kind` 或第一个参数区分；旧名 `deploy-screensavers.ps1`、`install-screensavers.sh` 再保留一个版本，参数与作用不变。NAS 上的屏保命令仍写 `install-screensavers.sh`：ADR 0014 以来的每个 release 都有它，当前 release 或产品回滚后的 release 不含 `install-media-pool.sh` 时同样可用。
2. 以 root 核对输出的池 ID 后安装：

   ```bash
   /usr/lib/a-nas/install-screensavers.sh <池 ID>
   ```

   脚本把暂存的视频复制进对象库并逐个复核 SHA-256，任一不符即在改动前停止。池 ID 由清单内容计算，暂存清单与命令中的 ID 不符时拒绝。全部通过后建池、原子切换 `current`；页面只在打开时读一次清单，所以 Kiosk 在运行时由脚本重启，没有运行时不启动它。产品服务无需重启。再次安装同一个池不会改变池，但仍会重启运行中的 Kiosk。
3. 按验收第 7 项复核清单数量和 Range 请求。

### 首次升级

[issue #49](https://github.com/zhongwater123/A-NAS/issues/49) 之前的安装器把每个池放在 `/var/lib/a-nas/screensavers/<release>/`，没有 `current`。首次安装包含 ADR 0014 的 release 时，系统安装器把其中最近安装的池以硬链接导入对象库并设为当前池，既不复制也不需要重新上传；导入失败时只打印警告，升级照常完成，本地控制台显示壁纸。

此后若又用不含 ADR 0014 的旧安装器装过带视频的 release，新视频只在 `/var/lib/a-nas/screensavers/<release>/` 中，不会播放。以 root 导入：`/usr/lib/a-nas/install-screensavers.sh --import /var/lib/a-nas/screensavers/<release>`。

导入后，按 release 存放的旧池都是多余副本。清理前先确认当前池可用，并列出候选目录：

```bash
pools=/var/lib/a-nas/screensavers
readlink "$pools/current"                              # 必须是 pools/<池 ID>
(cd "$pools/current" && sha256sum --check --quiet SHA256SUMS)
find "$pools" -mindepth 1 -maxdepth 1 -type d ! -name objects ! -name pools
```

确认列表中只有旧 release 目录、且清单与 Range 请求都正常后，才逐个 `rm -r -- "$pools/<release>"`。被导入的池与对象共享数据，删除它的目录不影响播放；其他目录是独立副本，删除后释放空间。删除前逐个核对目录中每个视频的 SHA-256 都在 `current/SHA256SUMS` 中。不要删除 `objects`、`pools` 或 `current`。

单视频时期的安装可能在 `$pools` 根部留下独立的 `.mp4`（Experimental NAS 为 `computer-chip.mp4`），导入不会处理它。其 SHA-256 在 `current/SHA256SUMS` 中时是副本，可以删除；不在时是独有视频。要保留它，以 root 把它复制到暂存账号目录，下载到开发机后用 `scripts/deploy-media-pool.ps1 -Kind screensavers` 与当前池的视频一起暂存为新池，安装新池并用 `cmp` 确认新池中的对应文件与原文件相同后再删除原文件。2026-10-10 Experimental NAS 按此加入后，当前池为六条。

## 硬件视频解码

Debian 13 的 Chromium 154 默认通过 VA-API 用 GPU 解码视频，不需要额外的启动参数：`AcceleratedVideoDecoder`、`AcceleratedVideoDecodeLinuxGL` 与 `AcceleratedVideoDecodeLinuxZeroCopyGL` 都是默认开启的特性，Debian 的 amd64 构建也带着 VA-API。它缺的只是 GPU 的 VA-API 驱动。没有驱动时，Chromium 在 CPU 上解码，再把每一帧上传给 GPU。Experimental NAS 装驱动前，播放 1080p 屏保时 kiosk 会话约占 0.87 个核，装上后约 0.53 个核，其中解码本身从约 0.33 核降到 0.03 核（[调查](../investigations/2026-10-28-screensaver-video-cpu.md)）。不要往启动器里加 `--enable-features=…`：这些已是默认值，特性改名后旧名字只会被静默忽略。

驱动按 GPU 选择：Intel 核显（Broadwell 及以后，Experimental NAS 的 UHD 730 属于此列）用 `intel-media-va-driver`，AMD 用 `mesa-va-drivers`；Chromium 不支持 NVIDIA 的 VA-API 驱动。`a-nas-console` 依赖其中之一，默认装 Intel 的；AMD 显卡的设备先装 `mesa-va-drivers`，再装 `a-nas-console`。启动器在找不到任何 VA-API 驱动时向 kiosk 的 journal 写一行 `no VA-API driver is installed`。

装好 `a-nas-console` 后，以 root 核对驱动并重启 kiosk：

```bash
vainfo --display drm --device /dev/dri/renderD128 2>&1 | grep -E 'Driver version|VAProfileH264High'
systemctl restart anas-kiosk@tty1.service
```

`vainfo` 应显示 `Intel iHD driver`，并列出 `VAProfileH264High : VAEntrypointVLD`。

kiosk 中打不开 `chrome://gpu` 与 `chrome://media-internals`，开远程调试又会把已登录的本机会话交给本机任何账号，所以改由内核核对：i915 在 `/proc/<pid>/fdinfo` 中按客户端记录每个 GPU 引擎的忙碌时间。屏保播放时运行 [`measure-local-console-cpu.sh`](../../scripts/measure-local-console-cpu.sh)，它只读：

```bash
# 开发机上，只读账号只能看到 CPU 与线程：
ssh a-nas 'bash -s 60' < scripts/measure-local-console-cpu.sh
```

[测量脚本](../../scripts/measure-local-console-cpu.sh)用内核启动后的经过时间计时（[测试](../../scripts/test_local_console_measurement.py)），系统校时不影响比率。线程、GPU 引擎和驱动只取 `a-nas-kiosk` 的 Cage 会话内进程；`user slice` 仍是该账号整个 slice 的 CPU。采样期间 Cage 重启、换会话，或 CPU 计数、计时异常时不报告结果，请复测。GPU 比例来自两次采样，不能证明期间所有客户端都未变化。以 root 或 kiosk 账号运行时，还会列出各 GPU 引擎的忙碌比例与已加载的驱动。脚本不随 release 安装，像其他 root 步骤一样由暂存账号上传，root 复制到 `/root` 并核对 SHA-256 后运行。硬件解码生效时：

- `VA-API driver` 一行是 `iHD_drv_video.so`；
- `GPU video` 的忙碌比例大于 0；
- 最忙的线程里没有渲染进程的 `Media` 线程。

撤销：`apt purge intel-media-va-driver vainfo` 后重启 kiosk，Chromium 回到软件解码。

## 验收

1. 开机后直连屏幕显示 A-NAS 桌面，中文字体正常，键盘和鼠标可用。
2. 桌面右上角状态栏显示“模拟数据”或“实时主机”，CPU/内存仪表盘与网速有读数；打开“设置 → 概览”可读取对应状态（`173cbb5499ce` 及更早版本为“资源管理”）。
3. `ps` 显示 Cage 与 Chromium 均属于 `a-nas-kiosk`，Chromium 参数中不存在 `--no-sandbox`；该账号不能经 SSH 登录，也不能写暂存目录，检查命令见[迁移后的验证](#迁移后的验证)。
4. SSH 停止 `anas-api.service` 后，Kiosk 页面进入失联状态；恢复服务后自动重新连接。
5. `Ctrl+Alt+F2` 应切到恢复终端并能以 `Ctrl+Alt+F1` 返回；当前 Experimental NAS 未通过此项，见[开放调查](../investigations/2026-10-06-kiosk-browser-confinement.md)。
6. `F1`、浏览器导航、开发工具、不受控缩放和右键菜单不可逃离产品界面；当前 Experimental NAS 未通过 `F1` 和缩放项，不能把本地 Kiosk 视为面向非受信任用户的安全边界。
7. 请求 `/local-console/screensavers`，返回的匿名 URL 数应与 `current/SHA256SUMS` 的行数相同；逐个以 `Range: bytes=0-1023` 请求时均返回 `206` 和 1024 字节。NAS 默认没有 `curl`，在另一台局域网电脑上检查，Windows PowerShell 中：

   ```powershell
   $nas = 'http://<NAS 地址>'
   $videos = (Invoke-RestMethod "$nas/local-console/screensavers").videos
   $videos.Count
   foreach ($video in $videos) { curl.exe -s -o NUL -w '%{http_code} %{size_download}\n' -r 0-1023 "$nas$video" }   # 每行 206 1024
   ```

   macOS 或 Linux 的终端中用 `curl` 代替 `curl.exe`、`-o /dev/null` 代替 `-o NUL`，清单可用 `python3 -m json.tool` 查看（macOS 的 `python3` 随 Command Line Tools 安装）。
8. 登录后保持三分钟无输入，屏保应从池中选择一条，静音、居中铺满且无黑边；让视频自然结束，确认仍循环同一条而不切换。第一次移动鼠标或按键只退出屏保，不打开或操作下层应用；再次等待三分钟后应重新随机选择池内一条，允许与上次相同。
9. 临时使当前选中的一个已确认池文件不可读并重启页面时，应从剩余条目中补选一条；恢复权限后再验收。不要删除源文件或整个池来制造故障。
10. 管理员在“设置 → 个性化”把息屏设为 10 分钟后，本机屏幕保持 13 分钟无输入应变为纯黑（屏保先播放 10 分钟）；第一次移动鼠标或按键只回到桌面。退出登录后在登录页保持 13 分钟无输入同样变黑，唤醒后已输入的账号保留。验收后按需改回 30 分钟。行为见[个性化规格](../specs/personalization.md)。
11. 管理员在另一台电脑的浏览器中通过“设置 → 个性化 → 更换图片…”设置壁纸并改为“适应”，本机屏幕的桌面应在 1 分钟内换成该图片，空白处为深蓝色；“恢复默认”后在 1 分钟内回到默认壁纸。
12. 屏保播放时按[硬件视频解码](#硬件视频解码)以 root 运行测量脚本：硬件解码生效，kiosk 会话（`session scope`）远低于 0.3 个核；转为黑屏后再测一次，会话接近 0，最忙的线程里没有持续出帧的 `Compositor` 与 `VizCompositor`。两次的数据写进[调查](../investigations/2026-10-28-screensaver-video-cpu.md)。

如果分辨率、方向或 UI 大小不正确，先在同一 Wayland 会话中用 `wlr-randr` 临时验证，再更新 `/etc/a-nas/site.conf` 中的 `ANAS_KIOSK_*` 并运行 `a-nas-site`；不要在不知道输出名称时写死显卡或 connector。

## 回滚

从 SSH 管理会话执行：

```bash
systemctl disable --now anas-kiosk@tty1.service
systemctl set-default multi-user.target
systemctl reset-failed
```

这只关闭本地显示会话，不停止 A-NAS API、Host Agent 或 SSH。单元与 PAM 配置随软件包保留，但不启用，所以升级后本地显示会话保持关闭。

按[实机配置手册](provision-v1.0.1-experimental-storage.md#回滚)回滚产品不会改变正在播放的屏保池。媒体回滚就是重新安装一个已安装的池，不需要暂存区：

```bash
ls -l --time-style=long-iso /var/lib/a-nas/screensavers/pools
cat /var/lib/a-nas/screensavers/pools/<池 ID>/SHA256SUMS
/usr/lib/a-nas/install-screensavers.sh <池 ID>
```

Experimental NAS 上原来五条视频的池为 `53e12079d8d50c4c`，2026-10-10 起的当前池是六条视频的 `68299080c557c520`。切换后脚本在 Kiosk 运行时重启它，重新打开的页面从切回的池中选择屏保。之后按验收第 7 项复核清单数量和 Range 请求。不要删除当前池作为回滚手段；对象和旧池的清理不属于常规回滚，必须另行确认。

## 依据

- [Cage 官方 systemd 启动说明](https://github.com/cage-kiosk/cage/wiki/Starting-Cage-on-boot-with-systemd)
- [Debian 13 Cage 手册](https://manpages.debian.org/trixie/cage/cage.1.en.html)
- [systemd.exec 对 PAM、TTY 和运行时目录的说明](https://manpages.debian.org/trixie/systemd/systemd.exec.5.en.html)
- [Chromium 154 的视频解码特性](https://chromium.googlesource.com/chromium/src/+/refs/tags/154.0.8037.92/media/mojo/services/gpu_mojo_media_client_linux.cc)与 [VA-API 说明](https://chromium.googlesource.com/chromium/src/+/refs/tags/154.0.8037.92/docs/gpu/vaapi.md)
- [本地控制台屏保规格](../specs/local-console-screensaver.md)
- [个性化规格（息屏）](../specs/personalization.md)
- [ADR 0014：屏保视频是系统盘上的长期媒体](../adr/0014-keep-screensaver-videos-as-system-disk-media-outside-releases.md)

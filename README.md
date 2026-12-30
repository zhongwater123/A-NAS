# A-NAS

基于 Debian 的家庭 AI NAS：在网页桌面里管理文件、相册与影音，每位成员有自己的 AI 助手 VNAS。项目首先保证存储、权限、备份与恢复可靠；AI 是可关闭、可审计、可替换的上层能力，其中照片识别在设备上离线运行，VNAS 使用云端模型。

[![CI](https://github.com/zhongwater123/A-NAS/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/zhongwater123/A-NAS/actions/workflows/ci.yml)

> [!WARNING]
> 实验阶段：实验 NAS 跟随主干部署，只放可丢弃的测试数据，不是家庭生产版。当前基线是 [v1.0.1 基础存储与共享闭环](docs/releases/v1.0.1.md)，实机验收完成前只发布 `v1.0.1-rc.N`。已部署什么、还差哪些验收，见[当前状态](docs/status/CURRENT.md)。

![A-NAS 的网页桌面：左侧的系统快捷栏、应用图标与右上角的状态栏（模拟数据）](docs/images/web-desktop.webp)

局域网里的电脑和手机用浏览器访问 NAS；NAS 直连的屏幕运行同一个桌面。在外面经设备的域名以 HTTPS 访问已经做好，默认关闭，[第一版暂缓开放](docs/decisions/2026-11-09-home-network-first.md)。

## 功能

每项链接到它的规格，规格写行为与边界；实现阶段见[规格索引](docs/specs/README.md)。

**存储与文件**

- [文件与共享](docs/specs/basic-storage-and-sharing.md)：每位成员一个个人空间，全家共用一个 Shared；网页与 Windows SMB 都以登录者本人的 Linux 身份读写，由内核 ACL 授权，删除先进回收站。
- [硬盘与数据卷](docs/specs/disk-roles-and-redundancy.md)：新硬盘在设置中加入数据卷，选镜像、扩容或条带；镜像少一块盘时继续服务。
- [备份中心](docs/specs/backup-center.md)：定时快照、智能保留、历史版本与整体恢复；备份到外接盘仍在规划。
- [传输中心](docs/specs/transfer-center.md)与[成员分享](docs/specs/member-sharing.md)：可续传上传、打包下载，成员之间分享固定副本。

**相册与影音**

- [相册](docs/specs/photo-library.md)：时间线、动态照片与视频；搜索、AI 聚合、人物宠物识别和照片中的文字，都由设备上离线运行的本地模型完成。
- [影视中心](docs/specs/media-center.md)与[音乐](docs/specs/music.md)：原地索引影片与音频，浏览器不能直接播放的格式在设备上转换。
- [剪辑中心](docs/specs/videocut-center.md)：选一批视频和一首歌，写一句要求，得到跟着音乐剪好的成片。首版默认关闭，改版在 `videocut-center` 分支上进行。
- [照片打分](docs/specs/photo-scoring.md)：可移除模块，选定的成员给照片打美学分，打分结束后整体移除。

<img src="docs/images/photo-library.webp" width="640" alt="相册：按日期排列的时间线、图库切换与搜索框（模拟数据）">

**家庭与 AI**

- [家庭中心](docs/specs/family-center.md)：家人在宝宝频道里一起记录照片视频、录音、身高体重、疫苗与大事记。
- [家庭待办](docs/specs/family-todos.md)：缴费、复查、续保这类事记在一处，全家都能看到和处理，到期前提醒。
- [墨水屏](docs/specs/eink-screens.md)：家里的墨水屏定时取回 NAS 画好的画面，可以放待办、[玄关或宝宝](docs/specs/eink-screens-second-batch.md)。
- [共享工作区](docs/specs/shared-workspace.md)：成员一起写 HTML 页面，经授权后用自己电脑上的 Claude Code 或 Codex 修改，保留全部版本。
- [AI 助手 VNAS](docs/specs/ai-assistant.md)：每位成员一个沙箱中的 Hermes Agent，能查文件和照片、整理内容、定时办事，只读本人能读的位置，写入前由本人确认。随主软件包安装，管理员在“设置 → VNAS”中填写 DeepSeek 密钥后全家可用。
- [虚拟伙伴](docs/specs/virtual-companion.md)：桌面上的“大肥鱼”，随 VNAS 的对话切换动作。
- [网页搜索](docs/specs/web-search.md)：内置 SearXNG，在桌面上直接搜索互联网，管理员可以关闭。

<img src="docs/images/family-center.webp" width="640" alt="家庭中心：宝宝频道的时间线，有日志、照片与大事记（模拟数据）">

**系统**

- [应用中心](docs/specs/app-center.md)与[容器管理](docs/specs/container-management.md)：安装第三方应用，管理 Docker 容器。
- [设置](docs/specs/settings.md)：账号与权限、存储、个性化、系统健康、设备温度、任务管理器、日志，以及管理员可选开启的终端。
- [系统更新](docs/specs/system-update.md)：在设置中下载并安装新版本，安装后检查不通过时自动回到原来的版本。
- [宿主机网络与手机直连热点](docs/specs/host-network-and-phone-hotspot.md)：管理有线与 Wi-Fi 连接；手机连不上局域网时，加入 NAS 的热点就能上传，需要受支持的 USB 无线网卡。
- [局域网访问](docs/specs/lan-web-access.md)、[互联网访问](docs/specs/internet-access.md)，以及直连屏幕的[开机动画](docs/specs/boot-ident.md)与[屏保](docs/specs/local-console-screensaver.md)。

## 设计要点

![A-NAS 架构图。家庭成员用网页桌面、设备屏幕或手机浏览器使用服务，也可以向 VNAS 提要求；Windows 经 SMB 3 访问文件，电脑上的 Claude Code 或 Codex 经 MCP 接入共享工作区。设备内从上到下是智能体、理解、服务、系统、存储与硬件六层：VNAS 只经模型网关访问云端的 DeepSeek，从检索索引查照片，提出的更改由本人确认后交给文件代理写入存储。](docs/images/architecture.webp)

- **更改由本人确认**：VNAS 在自己的沙箱里运行，个人空间与共享空间对它只读。要改其中的文件时，它先列出全部改动，本人确认后由文件代理以本人的身份执行（[ADR 0024](docs/adr/0024-run-a-sandboxed-hermes-agent-per-member.md)）。
- **敏感号码用句柄代替**：相册从照片中读出的证件号、银行卡号、账号与手机号留在设备上，VNAS 和云端模型拿到的是句柄，号码只在成员自己的窗口里显示（[照片文字](docs/architecture/photo-ocr.md)）。对话、VNAS 读取的文件与其他照片信息会发给 DeepSeek，管理员填写密钥时要先确认这一点。
- **照片识别在设备上完成**：画面语义、物体、人物宠物与文字都用本地模型识别，运行模型的进程没有网络，也看不到数据卷（[ADR 0016](docs/adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)）。
- **权限由系统内核判断**：网页、Windows 与 VNAS 的更改都以成员本人的 Linux 身份读写，由同一套 ACL 授权（[ADR 0008](docs/adr/0008-use-unified-linux-identities-and-filesystem-acls.md)）；产品服务没有 root 权限，特权操作由 Host Agent 按固定的类型执行（[ADR 0007](docs/adr/0007-use-btrfs-sqlite-and-a-typed-privilege-boundary.md)）。
- **坏一块硬盘仍能使用**：数据卷选镜像时，两块硬盘各存一份，缺一块时继续读写，换上新盘后恢复冗余（[ADR 0025](docs/adr/0025-span-the-data-volume-across-disks-with-btrfs-profiles.md)）；误删与误改用快照和历史版本找回。

<img src="docs/images/assistant.webp" width="640" alt="VNAS 窗口：按要求找到三张照片，写好出行清单，等本人在确认卡片上同意后才保存到个人空间（模拟数据）">

## 硬件

硬件选型、机箱打印与整机组装都由我们完成，到现在做了三代设备：

| 方案 | 现状 |
|---|---|
| 第一代：树莓派与硬盘盒 | 早期方案 |
| 第二代：x86，Intel i3-12100、16 GB 内存、NVMe 系统盘、两块 SATA 硬盘组成镜像，屏幕装在机箱上 | 现在的实验 NAS，[中端参考机](docs/decisions/2026-11-18-device-tiers.md) |
| 第三代：ARM，ATK-DLRK3588 开发板（RK3588、8 GB 内存） | 低端参考机，[已完成安装、启动与重启验证](docs/releases/rk3588-arm64-milestone-2026-11-18.md)；`main` 上的 arm64 构建待重做（[#712](https://github.com/zhongwater123/A-NAS/issues/712)） |

第二代的机箱采用公开设计，屏幕部分用 AI 辅助修改建模，由我们 3D 打印后拼装。机箱的模型文件不在本仓库。

## 快速开始

第一次体验网页桌面，只需自己的开发机。下面两条命令在 Linux 终端或 Windows 的 WSL2 终端运行，使用模拟数据，不碰真实磁盘。macOS 请用 [Colima 预览步骤](docs/development/environments/macos.md#fake-预览)。如果要跑检查、复测模型或验收设备，先[按任务选运行环境](docs/development/LOCAL_ENVIRONMENT.md#按任务选运行环境)。

在检出根目录执行，需要 make、gcc、Go（版本见 `.go-version`）与 Node（见 `.nvmrc`）；空的 Windows 电脑先按[从空电脑开始](docs/development/environments/windows.md#从空电脑开始)装好：

```bash
make web-build
ANAS_HOSTSTATE_MODE=fake go run ./cmd/anas-api
```

然后在浏览器中打开 `http://127.0.0.1:8080/`，按页面提示创建管理员。`ANAS_HOSTSTATE_MODE` 没有默认值，不设置时服务拒绝启动。其他变量、终端与 Docker 的本地模式见 [开发环境](docs/development/LOCAL_ENVIRONMENT.md#在本地运行)。

## 部署到设备

A-NAS 以签名软件源中的 Debian 软件包发布（[ADR 0034](docs/adr/0034-release-as-signed-debian-packages-and-update-devices-with-sysupdate.md)）。开发机跑完门禁与系统测试后，用 `make release` 把软件包放进软件源；软件源复制到 NAS 后，设备所有者以 root 用 apt 安装、升级与回滚，用 `a-nas-check` 检查。步骤见[部署 A-NAS 软件包](docs/runbooks/deploy-a-nas-packages.md)，破坏性的磁盘操作见[实机配置手册](docs/runbooks/provision-v1.0.1-experimental-storage.md)，其余见[运行手册索引](docs/runbooks/README.md)。

## 架构

产品服务与 Host Agent 用 Go，网页桌面用 React、TypeScript 与 Vite，相册的本地 AI Worker 用 Python；控制面数据库是 SQLite/WAL，数据卷是 Btrfs（[ADR 0007](docs/adr/0007-use-btrfs-sqlite-and-a-typed-privilege-boundary.md)）。各组件以不同的系统身份运行，特权只在 Host Agent 中；数据流与不变量见[架构总览](docs/architecture/OVERVIEW.md)。

| systemd 单元 | 身份 | 职责 |
|---|---|---|
| `anas-api` | `a-nas` | 产品服务：网页桌面与 REST API，只监听回环地址 |
| `anas-host-agent` | root | 类型化的特权操作（身份、ACL、卷、Samba、快照）与文件代理；不提供任意 Shell |
| `anas-photos` | `a-nas-photos` | 相册服务，独占数据卷上的照片库（[ADR 0011](docs/adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md)） |
| `anas-shares` | `a-nas-shares` | 成员分享的独立副本（[ADR 0023](docs/adr/0023-isolate-member-share-copies-in-a-dedicated-service.md)） |
| `anas-family` | `a-nas-family` | 家庭中心、家庭待办与墨水屏（[ADR 0029](docs/adr/0029-keep-the-baby-as-a-profile-and-channel-photos-in-the-shared-library.md)） |
| `anas-workspace` | `a-nas-workspace` | 共享工作区：成员与他们的 agent 共写的 HTML 页面，无网络（[ADR 0040](docs/adr/0040-let-members-agents-edit-shared-pages-through-agent-tokens.md)） |
| `anas-assistant@` | 成员本人 | VNAS：每位成员一个 Hermes Agent，沙箱中没有外网（[ADR 0024](docs/adr/0024-run-a-sandboxed-hermes-agent-per-member.md)） |
| `anas-assistant-gateway` | 动态身份 | 模型网关：保管 DeepSeek 密钥，是 VNAS 唯一的对外出口 |
| `anas-videocut`、`anas-videocut-compute` | `a-nas-videocut`、`a-nas-videocut-compute` | 剪辑中心与它的计算 Worker，无网络（[ADR 0038](docs/adr/0038-keep-montage-media-in-the-photo-library.md)） |
| `anas-ai` | `a-nas-ai` | 相册的本地 AI Worker，经套接字按需启动，无网络、看不到数据卷（[ADR 0016](docs/adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)） |
| `anas-ffmpeg@` | 动态身份 | FFmpeg Worker（FFmpeg 与 libheif），按连接启动，无网络、看不到数据卷 |
| `anas-vectors@` | `a-nas-vec-<所有者>` | 向量索引：每个所有者一个可重建的 Qdrant 实例，无网络（[ADR 0028](docs/adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md)） |
| `anas-search` | `a-nas-search` | 网页搜索（SearXNG），看不到数据卷（[ADR 0030](docs/adr/0030-ship-web-search-as-a-built-in-searxng-service.md)） |
| `anas-phone-hotspot` | root | 手机直连热点，管理员开启时运行 |
| `anas-update` | root | 系统更新，由定时器触发检查、下载与安装 |
| `anas-container-agent` | `anas-container` | Docker 的类型化代理（[ADR 0009](docs/adr/0009-use-docker-engine-through-a-dedicated-container-agent.md)） |
| `caddy`、`smbd` | — | 局域网 Web 入口（[ADR 0012](docs/adr/0012-serve-the-web-desktop-on-the-lan-over-http-through-caddy.md)）、启用时的互联网入口（[ADR 0032](docs/adr/0032-reach-the-web-desktop-from-the-internet-through-an-edge-relay.md)）与 SMB3 |
| `anas-kiosk@tty1` | `a-nas-kiosk` | 直连屏幕上的 Cage + Chromium |

表中只列主要的服务，为它们转接网络、定时或准备环境的其余单元在 [deploy/systemd/system](deploy/systemd/system)。照片打分模块的 `anas-module-scoring` 不在主软件包里，随它的安装脚本安装。

## 参与开发

- 开发者：从[按任务选运行环境](docs/development/LOCAL_ENVIRONMENT.md#按任务选运行环境)开始；提交改动见[提交与 PR](CONTRIBUTING.md#提交与-pr)。
- AI Agent：从 [AGENTS.md](AGENTS.md) 开始，它是唯一的项目指令文件，Claude Code 直接读取。

## 文档导航

| 我想了解 | 看这里 |
|---|---|
| 现在部署了什么、下一步、等谁决定 | [当前状态](docs/status/CURRENT.md) |
| 某个功能应该怎样表现 | [规格索引](docs/specs/README.md) |
| 组件边界、数据流与不变量 | [架构总览](docs/architecture/OVERVIEW.md) |
| 难以逆转的技术决定及其原因 | [ADR](docs/adr/README.md) |
| 用户作出的产品决定 | [决定记录](docs/decisions/README.md) |
| 安装、部署、恢复与磁盘操作 | [运行手册](docs/runbooks/README.md) |
| 各版本的变化 | [CHANGELOG](CHANGELOG.md)、[发布记录](docs/releases/README.md) |
| 产品与领域用语 | [CONTEXT.md](CONTEXT.md) |
| 早期产品背景与研究 | [PROJECT_CONTEXT.md](PROJECT_CONTEXT.md)（不代表当前状态） |

文档的分类与维护规则见[文档系统](docs/README.md)。

## 版权

© 2026 A-NAS 作者。保留所有权利。本仓库公开供查看，没有附开源许可证：未经著作权人书面许可，不得复制、修改、分发本仓库的代码与文档，也不得用于任何商业用途（[决定记录](docs/decisions/2026-11-17-all-rights-reserved.md)）。

自带许可证的第三方代码仍按其许可证使用，例如 [CasaOS 应用目录](internal/appstore/catalog/NOTICE.md)（Apache-2.0）、[Hermes 界面代码](web/src/assistant/hermes/LICENSE)与 [dsh-pet](web/src/companion/dsh-pet/LICENSE)（MIT）。

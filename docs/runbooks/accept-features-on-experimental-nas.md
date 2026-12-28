# 在实验 NAS 上验收已部署的功能

状态：draft
更新时间：2026-12-28

## 目的

功能合并并部署到 Experimental NAS 后，在真实硬件、局域网浏览器与本机屏幕上核对自动化测试与系统测试覆盖不到的行为。每节对应一个模块；一节全部通过后删掉该节，把证据写进对应 PR、规格的验收证据或调查记录（同时把调查的状态改为 `resolved`），并更新[当前状态](../status/CURRENT.md)。状态为 `fixed` 的调查都在本手册中有一项链接它（[状态词](../investigations/README.md#状态)）。v1.0.1 闭环（Web/SMB 双向读写、回收站、快照、重启与审计）不在本手册，见[实机配置与验收手册](provision-v1.0.1-experimental-storage.md#功能验收)。

## 前提与风险

- 权限：管理员与至少一名成员的 Web 账号；需要 root 的核对由设备所有者执行，开发机只有只读 SSH。
- 目标：Experimental NAS 当前的 release，开始前记下 `dpkg-query -W a-nas`。
- 风险：只用可丢弃测试数据；安装应用、上传与扫描会占用数据卷空间与 CPU。
- 停止条件：数据卷离线或只读、服务反复重启、出现非预期的数据丢失时停止，按[调查模板](../investigations/_TEMPLATE.md)记录。
- 先小后大：几个服务接力完成的功能（如剪辑中心），先用最小样本走通全程，例如一段一分钟以内的视频和一首歌，确认每一步都能走完、每处等待都写明在等什么；再换真实数据测用时、内存与质量。先上真实数据，链路上的问题会藏在几十分钟的分析之后（[调查](../investigations/2026-11-19-montage-job-stalls-on-the-experimental-nas.md)）。

## 步骤

### Host Agent、应用安装与 FFmpeg Worker

- Host Agent（#166）：核对 `CapBnd`、`systemd-cgls` 中文件 Worker 与终端 Shell 各自的 scope、裸机上 `/sys` 是否只读，以及加盘后 udev 重新探测是否仍正常；运行一周后查看 `MemoryPeak` 与 `TasksCurrent`，确认上限合适（[调查](../investigations/2026-10-21-host-agent-single-failures-stop-everything.md)）。
- 不接网线开机（[调查](../investigations/2026-11-30-host-agent-needs-run-samba-before-smbd.md)）：由设备所有者拔掉网线正常重启。开机后 `systemctl is-active anas-host-agent` 为 `active`、`systemctl show -p NRestarts --value anas-host-agent` 为 `0`，本机屏幕上能打开文件管理；接回网线后 smbd 启动，局域网电脑能连上 SMB。
- 更新请求（#491）：更新服务正在做定时检查时，在“设置 → 系统更新”点“检查更新”，页面上的检查时间随后更新，请求没有留在状态目录里（[调查](../investigations/2026-11-16-system-update-request-handoff.md)）。
- 应用安装（#169）：安装过程中重启容器代理，确认显示安装被中断且没有留下容器（[调查](../investigations/2026-10-21-failed-app-install-shown-as-installed.md)）。
- 应用身份由容器代理自己解析（#249）：在应用中心打开一个已安装应用的安装计划，运行身份与 NAS 上 `id app-<id>` 的 UID、GID 一致。
- FFmpeg Worker（#168）：相册服务日志出现 `photo jobs recovered`，此前失败的 HEIC 照片得到缩略图（[调查](../investigations/2026-10-21-media-worker-shared-budget.md)）。

### 文件管理、登录与账号

- Agent空间（#177）：更新 Host Agent 与产品服务后，Web 不能改名、移走或删除管理目录，但本人仍能在自己的子目录写文件、其他成员可读；Windows SMB 看不到且不能打开 Shared 中名为 `Agent空间` 的条目，普通 Shared 文件仍可协作。若升级时出现 `.displaced-*`，先保存原位置、所有者及内容清单，由管理员确认保留数据的去向，不自动接管回管理目录（[调查](../investigations/2026-10-27-agent-space-policy-directories.md)）。
- 跨空间移动（#180）：只用可丢弃目录，在 Web 从 Shared 移到个人空间，复制期间经另一成员的 SMB 新增和覆盖文件；移动者可从源空间回收站恢复这些内容，其他成员不可读取其回收站。用没有并发写入的文件核对移动前后的修改时间一致。源副本在回收站中继续占用容量，验收结束后只清理本次测试数据（[调查](../investigations/2026-10-27-cross-space-move-lost-source-changes.md)）。

- 文件管理三栏缩放、左右栏收起、列表/图标切换、排序、上传入口与资源文件夹跳转；在个人空间与 Shared 上传、删除、恢复（[issue #38 调查](../investigations/2026-10-08-host-agent-loses-setuid-under-systemd.md)）。
- 回收站批量恢复，原文件夹已删除时恢复到空间根目录；双击预览 20 MB 照片与 PDF；容量单位为 1024 进制（[规格](../specs/size-units.md)）。核对后在“问题反馈”中把 Codex 的 6 条建议标为已处理。
- 超长、Windows/macOS 不兼容与只差大小写的名称被拒绝；Windows SMB 能打开 Web 新建的文件夹。
- 缩略图与预览：HEIC/HEIF 照片可以预览，视频有缩略图（[调查](../investigations/2026-10-14-file-media-previews.md)）；重访视频较多的文件夹时缩略图直接出现，重启产品服务后不重新生成（[缓存调查](../investigations/2026-10-14-file-preview-cache.md)）。
- 列表跟随当前文件夹（#264）：在几个文件夹与空间之间快速来回点击，列表始终是最后打开的文件夹；在子文件夹中重命名一个条目，它留在原处（[调查](../investigations/2026-10-26-file-listing-navigation-race.md)）。
- 回收站与对账（#164）：一人在共享空间反复列目录，另一人删除并恢复带子文件夹的文件夹，恢复成功、子条目不变（[调查](../investigations/2026-10-21-stale-reconcile-scan-rewrote-trash-rows.md#后续工作)）。
- 回收站恢复后原 Windows SMB 会话的可见性（#9）：按 [v1.0.1 实机验收](provision-v1.0.1-experimental-storage.md#功能验收)执行，结果写入[目录租约调查](../investigations/2026-11-30-smb-directory-cache-after-web-restore.md)。
- 按范围对账（#167）：按[调查的后续工作](../investigations/2026-10-21-whole-space-reconcile-scale.md#后续工作)记录大空间列目录的耗时，核对经 SMB 改名后的打开、影视中心的扫描间隔与复制大文件夹时的其他操作。
- 会话：本机屏幕退出并重新登录一次，之后跨夜和重启仍保持登录；局域网浏览器登录满 12 小时后回到登录页并提示“登录已过期”（[调查](../investigations/2026-10-09-local-console-disconnected-after-session-expiry.md)）。
- 会话只在登录时的客户端上有效（#205）：局域网浏览器重新登录一次、本机屏幕保持登录；打开一个应用的网页后桌面仍登录；CSP 下 PDF 预览、终端、VNAS、影视与音乐播放正常。
- 账号规则（#101）：按管理员、成员与被禁用账号核对登录、禁用、重置与改密。
- 身份同步（#261）：按[调查的后续工作](../investigations/2026-10-26-smbstatus-warning-fails-identity-sync.md#后续工作)核对产品服务启动后的身份同步日志、已禁用账号的登记，以及被禁用成员没有 SMB 会话。
- SMART 改为后台读取（#126）：日志中 smartctl 被杀与超时的条数、大文件夹的加载耗时、数据盘能否待机（[调查](../investigations/2026-10-15-host-agent-smart-on-every-request.md)）。
- 温度与风扇（#360）：部署后只读核对 `name` 为 `nct6798` 的 hwmon 目录中的 `fan2_input`，在“设置 → 概览”与“任务管理器 → 设备运行状态”确认 2 号风扇可见且转速相符；不拔风扇或改写传感器。异常 SMART 温度由本地故障夹具验证，实机只确认其他设备指标持续可用（[调查](../investigations/2026-11-09-hwmon-truncation-and-smart-temperature.md)）。

### 备份中心与存储

- 快照清扫（#204）：部署前后记下 `.a-nas-snapshots` 的条目数并查看清扫日志，确认大空间出现凌晨 3 点的定时快照（[调查](../investigations/2026-10-21-snapshot-listing-cut-at-one-mebibyte.md)）；各空间默认的每日快照都出现。
- 实测“找回文件 → 最近删除或移走”在真实空间上的耗时。
- 硬盘用途（#149、#198）：加盘后不重启即显示为已使用（[调查](../investigations/2026-10-20-added-disk-shown-unused-until-reboot.md)），生成计划后可以取消；按[加盘手册](add-a-disk-to-the-data-volume.md)补做 Scrub。
- 镜像缺盘（M2）：2026-11-10 部署后重启，mount unit 已不再随单块设备停止（`StopPropagatedFrom=` 为空）；还要按[镜像缺盘与更换硬盘](replace-a-mirror-disk.md)拔盘开机、接回，有空闲盘时验证更换（[调查](../investigations/2026-11-06-mirror-missing-a-disk.md)）。
- 存储计划不随页面中断（#165）：需要一块空闲盘。按[调查的后续工作](../investigations/2026-10-21-storage-plan-bound-to-browser-request.md#后续工作)在加盘执行中关闭页面，回来后向导接着显示并完成。
- 无法识别的设备（#263）：插入空读卡器或没有序列号的 U 盘，“设置 → 存储”照常列出其他硬盘，该设备说明原因且不可选（[调查](../investigations/2026-10-26-unidentified-device-blocks-host-state.md)）。
- 系统健康（#143）：概览的“健康检查”与 SMART、温度、挂载、只读、剩余空间和 Btrfs 错误计数一致。

### 桌面、设置与本机屏幕

- 手机直连热点（#615）部署后按[热点手册](prepare-experimental-nas-hotspot-radio.md#验证与回退)核对实体网卡切换、手机 HTTPS 登录与上传、有线入口和停止清理。
- 屏保与息屏：按[本地控制台手册](operate-local-kiosk.md#验收)，含个性化的第 10、11 项。直连屏幕是 iPad mini 的 LCD，系统调不了背光，Cage 0.2.0 也没有输出电源管理，黑屏期间背光仍亮；能否切断信号另行验证。
- 屏保与黑屏的 CPU：VA-API 驱动已于 2026-10-29 装上；部署覆盖期间停止渲染下层页面的版本后，按[本地控制台手册](operate-local-kiosk.md#验收)第 12 项测量；屏保播放时 kiosk 会话远低于 0.3 个核，黑屏时接近 0（[调查](../investigations/2026-10-28-screensaver-video-cpu.md)）。
- 程序坞悬停预览（#154）：本机屏幕上预览大文件夹或相册窗口时没有明显卡顿。
- 任务管理器（#125）：在实机硬件上核对各分页；GPU 使用率只支持 AMD amdgpu sysfs，其他驱动与 NPU 显示不可用。
- 管理员终端：root 按[开启管理员终端](enable-admin-terminal.md)执行一次后，在“设置 → 终端”打开。
- 头像与昵称（#104）：用 iPhone HEIC 照片从“NAS 文件”和“相册”各设一次头像，本机屏幕与局域网浏览器都显示新头像和昵称。
- 日志（#79）：局域网登录带客户端地址，Kiosk 登录显示为本机屏幕，系统日志能读到 `anas-host-agent` 与 `smbd` 并实时跟随。

### 相册

- 基础相册：按[验收相册 M1](accept-photo-library-m1.md)完成桌面上传、跨成员隔离、管理员查看、强制终止与断电，同时完成新相册界面的用户验收。
- 物体检测（#88）：按[复测整理速度](enable-photo-objects.md#复测整理速度可选)重排全部任务，确认闲时用上空余的核（[调查](../investigations/2026-10-13-idle-detection-used-one-core.md)）；再用家庭照片核对“检测到”与找相似。
- 人物与宠物（#119、#134）：首次扫描已有照片，记录每张耗时与 Worker 内存，再用家庭照片验收命名、合并、移出与搜索。
- 超大图片（#265）：上传超出解码预算的图片（如 16384 × 16384 的 16 位 PNG）被拒绝并说明原因，相册服务没有因内存上限重启（[调查](../investigations/2026-10-26-photo-decode-memory-budget.md)）。
- 视频（#146）：用 iPhone（HEVC、竖拍、实况 MOV）、安卓与摄像机的真实文件验收导入、封面、播放与转码负载。视频从 Catalog 第 13 次迁移起才有，回滚到更早的 release 前须先彻底删除视频资产。
- 向量索引（#411）：按[启用向量索引第 5 步](enable-vector-index.md#步骤)核对相册排序从索引读的结果与精确扫描一致（[读路径](../architecture/vector-index.md#读路径)）。
- 向量索引的就绪判断：部署后运行一周，`journalctl -u 'anas-vectors@*'` 中每条 `Qdrant exited before it accepted connections` 之前都有同一次启动的 `Main process exited`，正常运行的 Qdrant 不再被判启动失败（[调查](../investigations/2026-12-06-vector-readiness-takes-a-starting-qdrant-for-exited.md)）。
- 照片中的文字（[OCR 步骤 6](../architecture/photo-ocr.md)）：
  - 进度与资源：把仓库里的 [report-photo-text.py](../../scripts/report-photo-text.py) 放在相册服务账号可读的目录，从该目录执行 `sudo -u a-nas-photos python3 -I ./report-photo-text.py`。脚本只读 Catalog，把汇总写到标准输出。记录设备版本、统计时间、照片总数、分流与失败数、按文件名识别的截图中送读的比例，以及 AI 切片的 `memory.events`。相邻结果写入间隔只统计小于 15 分钟的间隔，包含排队和空闲时间。
  - 读取质量：准备 20–30 张可丢弃的代表性证件、票据、回单和截图，使用测试号码。逐张对照原图，记录自动通过的字段总数、其中有误的字段数及两者之比；分母为零时记为无可评样本。另记待核对原因和漏分流的截图、幻灯片数量。公开样本的结果与真实样本评估分别记录（[模型与核对指标](../architecture/photo-ocr.md)、[真实样本任务 #128](https://github.com/zhongwater123/A-NAS/issues/128)）。
  - 相册：用样本检查查看器面板、字段确认、更正、恢复识别结果、修改记录与撤回，再按更正后的文字搜索。只在专用测试图库关闭和打开“照片中的文字”，检查关闭后文字不可搜索、再次读完后更正与修改记录仍在。
  - 助手：按[助手工具与窗口](../architecture/photo-ocr.md#助手的工具)用测试号码问 VNAS。核对工具结果只给句柄，本人窗口显示原号码；证件无号码的一面也应拒绝取图。已分流但未读完或读取失败的样本应拒绝取图；已读完、仅含手机号的非文档截图可看，文字结果中的手机号仍是句柄。验收记录只写类型、计数和结论。

### 家庭中心

- [#363 数据一致性](../investigations/2026-11-05-family-data-integrity.md)：同次更新产品、相册与家庭服务后，用专用测试宝宝和可丢弃照片创建一篇含两张照片的日志；在相册回收其中一张、修改日志文字、恢复照片，确认两张仍在原记录中。去“设置 → 日志”的“家庭中心”类别查看本人操作，再换账号确认看不到前一账号的家庭操作。上传一段测试录音并播放，留言墙出现“读取更早的留言”时核对能读取旧信。
- 容量阈值、205 封留言、并发重试与清理期间上传的故障注入由[本地回归测试](../../internal/family/data_regression_test.go)覆盖；不要通过填满实验 NAS 或修改系统时间复现。结束后在界面删除本节新建的测试宝宝与测试照片；未得到预期结果时保留它们并记录 release 和操作顺序。

### 家庭待办

A、B 各用一个浏览器会话登录，B 是没有加入家庭中心的测试账号（待办[不要求加入](../specs/family-todos.md#边界与失败)）；没有就由管理员新建一个，不加入家庭中心，验收后在“用户与权限”里禁用。本机屏幕登录着任一账号。待办全家都能看到：下面两条在第 6 步之前也提醒其他账号，处理后在“最近处理”里留 30 天，所以只建、只改这两条。两个浏览器所在电脑的时区与 NAS 相同：提醒的档位按 NAS 的日期，“还有 N 天”按浏览器的日期，时区不同时两者可能差一天（[日期](../specs/family-todos.md#边界与失败)）。

1. A 在“待办”里新建“验收缴费”，截止日选今天。B 刷新：“待处理”里有这一条，右上角的“待办提醒”里也有（[场景](../specs/family-todos.md#新建一件待办全家都能看到)）。
2. A 在待办窗口“要提醒的”里点这一条的“知道了”，B 在“待办提醒”上点“关闭”。两人刷新：A 不再收到这条提醒，B 仍收到（[按人记](../specs/family-todos.md#到期提醒每档一次按人记)，[只关闭不算](../specs/family-todos.md#不点知道了下次还会出现)）。
3. B 在这一条的“更多操作”里选“推迟 7 天”。A 刷新：它在“推迟中”（[场景](../specs/family-todos.md#推迟)）。
4. B 在“更多操作 → 编辑”里把截止日改成明天。A 刷新：又收到这条提醒，写“还有 1 天”（[场景](../specs/family-todos.md#改截止日或重新打开)）。
5. A 新建“验收复查”，类别选医疗，截止日选今天。等本机屏幕按个性化设置的时间进入屏保，再唤醒：它的“待办提醒”写“一件医疗的事 今天截止”，不写标题（[场景](../specs/family-todos.md#本地控制台上的医疗类待办)）。
6. 把两条都标为已处理，它们移到“最近处理”。

按[验证](#验证)记录，另记 NAS 日期与两个浏览器。

### 影视中心与音乐

- 影视中心：直接播放与转码、字幕、成员间进度隔离、从影视中心上传、重命名片源与电视剧后片名和剧集的更新（[调查](../investigations/2026-10-15-media-rename-scan-race.md)），以及转封装和转码播放时前进、后退与拖动的等待时间和 CPU 占用。
- 音乐：用真实音乐文件验收首次扫描耗时、经 SMB 加入新歌后的增量扫描，以及局域网与本机屏幕播放。

### 传输中心

经局域网 Web 入口在 Wi-Fi 上：概况与批次的上下行速度、影视中心一次上传整季剧集时的完整列表与状态栏文件名、几 GB 文件的上传速度、断开 Wi-Fi 后续传、重启产品服务后从头上传与临时文件回收，以及成员向他人个人空间上传被 ACL 拒绝。Caddy 默认不缓冲请求体，分片应直接流入产品服务。

下载续传（#1413）：下载几 GB 的文件，中途断开 Wi-Fi 再接上，让浏览器继续下载。它从断点接着下，不报冲突，下载完的文件与原文件的 SHA-256 一致（[调查](../investigations/2026-12-25-download-resume-during-write.md)）。

### 手机直连热点

按[规格的验收](../specs/host-network-and-phone-hotspot.md#验收)：从有线入口在“设置 → 网络”开启热点，用 iPhone Safari 与 Android Chrome 连接，打开页面给出的 HTTPS 地址，浏览器直接接受证书，然后登录并上传多张照片和一个大视频；开着移动数据再试一次。关闭热点后，有线端 `/healthz` 正常，无线接口回到宿主机。证书的签发与续期见[热点证书](prepare-experimental-nas-hotspot-radio.md#热点证书)。

### 应用中心与 Docker

- 安装回滚时若遇到[读取日志迟迟没有结果](../investigations/2026-12-15-app-logs-delay-rollback.md)，核对容器代理日志和任务输出，确认诊断命令超时退出后仍继续回滚，并检查应用数据仍在。不要在使用中的设备上人为挂起 Docker。
- 软件包切换（#472）：按[部署手册](deploy-a-nas-packages.md)装包后，只读核对 `a-nas-docker-policy` 已安装并在 `apt-mark showmanual` 中，`/usr/lib/a-nas-docker-policy/check-address-pool` 返回 0，Docker 地址池、`docker0` 与切换前一致。不要在正在使用的 NAS 上清空配置或试验默认网段；无效配置与历史包回滚由一次性 systemd 容器验证（[调查](../investigations/2026-11-12-docker-policy-survives-product-rollback.md)）。
- 系统盘保护（#186）：更新产品服务、Host Agent 和容器代理后，在设置概览核对系统盘用量；选定可丢弃应用，备份需要保留的数据，按[容器代理手册](install-container-agent.md)验证新容器的日志轮转与卸载后的资源/数据保留。不要用真实应用或全局 prune 做破坏性压力测试，见[调查](../investigations/2026-10-27-app-system-disk-growth.md)。

- 安装前置检查（#185）：按[容器代理手册](install-container-agent.md#安装预留协议的升级顺序)先更新容器代理、再更新产品服务，然后正常安装一个可丢弃应用。再选两个端口相同的可丢弃应用（例如目录中的 FileDrop 与 pyLoad 都用 8000），装上一个并停止它，然后安装另一个：安装在接受前被拒绝，NAS 上没有新的 `app-<id>` 账号（`id app-<id>` 报错），也没有新建它的共享目录（[调查](../investigations/2026-10-27-app-install-preparation-order.md)）。
- 安装一个新应用，确认 [ADR 0015](../adr/0015-take-docker-and-caddy-from-their-upstream-repositories.md) 的版本与挂载检查放行正常安装；目录新增的 11 个应用逐个实机安装。
- 镜像下载重试：更新容器代理后重新安装 Immich。镜像仓库限流时，输出逐行出现“<服务>：镜像仓库限流，N 秒后重试（第 k 次）”，安装随后成功；5 次仍失败时，任务说明原因并保留已下载完成的镜像，再次安装不重新下载它们（`docker image ls` 核对），见[调查](../investigations/2026-10-28-registry-rate-limit-failed-install.md)。
- 应用身份（[ADR 0022](../adr/0022-reach-shared-folders-only-as-the-app-identity.md)）：重新安装此前以 root 运行的 Immich，确认它以应用身份运行、手机备份可上传；安装 Navidrome 与 qBittorrent，核对只读与可写共享空间（[调查](../investigations/2026-10-14-app-containers-and-the-shared-acl.md)）。
- 安装 n8n 确认持续运行；安装 OpenList 并用应用中心显示的密码登录。
- 桌面快捷方式（#103）：管理员与成员的桌面都出现 Immich，点击打开 `:2283`，停止后标注“未运行”。

### 成员分享

在局域网 HTTP 浏览器上（不是 localhost）验收发送、接收、私聊与保存（[调查](../investigations/2026-10-16-member-sharing-http-send.md)），以及 #157 的并排窗口、接收者状态、按讨论合并的提醒和自己的消息不计未读；分别重启产品服务与 Host Agent 后分享重新可用（[调查](../investigations/2026-10-15-member-sharing-service-startup.md)）。

用可丢弃文件，在产品服务重启、Web 入口刚恢复时立即发起分享及保存：可以暂时提示服务不可用，稍后重试应成功，不得把未撤回的分享显示为“已撤回”。确认接收者能读取独立副本、保存内容一致，随后真正撤回仍阻止继续读取；收集分享服务和产品服务日志（[#362 调查](../investigations/2026-11-04-share-bridge-generation-window.md)）。

最小化与历史（#182）：打开与另一账号的私聊后最小化分享窗口，浏览器开发者工具的网络面板中不再有对话内容的请求，桌面的未读徽标仍约每 30 秒同步；另一账号此时发来的消息在恢复窗口后接着出现，没有重复或缺失（[调查](../investigations/2026-10-28-share-history-polling.md)）。

### 共享工作区

在局域网浏览器与已连接的成员 agent 上走一遍[共享页面 M1](../specs/shared-workspace.md)。使用获准访问的测试账号和可丢弃的 HTML。记录包版本、浏览器、页面名和版本号；令牌只留在客户端配置中。

1. 上传含两个不同段落的 HTML，留存原文件。用浏览器打开 v1，点“选取”选中第二段。让 agent 描述当前选中的文字，核对它读到的页面、版本和段落。
2. 让 agent 只修改第二段。打开得到的新版本，确认第一段和标题保持原样、第二段出现约定的文字。在版本菜单导出 v1，与上传文件逐字节比较，再导出新版核对改动。
3. 由上传者把测试页面移到回收站，在共享工作区列表核对它已消失，再从回收站恢复。重新打开后仍能读取两个版本。验收结束仅将这张测试页面移回回收站。

任一步失败时记下使用的入口、预期版本、实际版本和提示，按本手册的验证步骤归档结果。

### 网页搜索

- 网站节奏与暂停（#364 修复，部署后待办 [#409](https://github.com/zhongwater123/A-NAS/issues/409)）：部署对应产品服务与搜索设置后，按[多账号节奏与资源验收](enable-web-search.md#多账号节奏与资源验收364)核对跨分类暂停、两名成员同时搜索、取消后的请求容量与缩略图加载，记录 512 MiB 下的内存峰值、压力和延迟（[调查](../investigations/2026-11-05-web-search-website-pacing.md)）。
- 空闲时的外发流量：按[启用手册](enable-web-search.md)查明没有人搜索时 SearXNG 向外发了什么。

### AI 助手（试用）

- 冷启动、内存、多人同时使用与开启 simple quota 的影响（[#116](https://github.com/zhongwater123/A-NAS/issues/116)）。
- VNAS 操作桌面（#156、#199）：删除、移动、改名、分享、复制、恢复、反馈与设置类的写入先问，新建、收藏与标签不问；终端、Docker 与应用中心每一步先问。
- 记忆：复盘自建的 `anas-photos` 出现在该账号“记忆”的“VNAS 自己总结”中（[调查](../investigations/2026-10-20-assistant-skills-hidden-by-name.md)）。
- 对话窗口：打开曾经崩溃的那段对话；仍显示“这个对话暂时无法显示”时，把浏览器控制台中 `VNAS conversation render failed` 之后的报错补进[调查](../investigations/2026-10-21-vnas-window-crash-and-stacked-cards.md)。
- 助手随 `a-nas` 一起更新（[启用 AI 助手](enable-ai-assistant.md)）。
- V1 转正（[决定](../decisions/2026-11-17-assistant-v1-cloud-model.md)）：按[启用手册的“验证”](enable-ai-assistant.md#验证)试用。

### 虚拟伙伴

- V1（[规格](../specs/virtual-companion.md)）：测闲置时伙伴与成员 Hermes 实例的 CPU 与内存，并在 Safari 上核对透明效果。
- [伙伴盖住毛玻璃时的亮带](../investigations/2026-12-02-companion-light-band-over-blur.md)：在本机屏幕上把设置窗口拖到 188,14，让伙伴的框盖住窗口左边约 65 像素，隔几分钟看一次，持续一天；再让她站在右上角盖住状态栏看一次。没见到亮带，把调查记录改为 `resolved`；见到了，按调查记录撤掉改动。

### 剪辑中心

按[演示手册](demo-montage-center.md)打开并走一次之后（2026-11-20 已完整出片一次，[基线](../architecture/montage-center.md#首版闭环的基线)），再核对：

- 生成途中刷新页面、关闭再打开窗口，进度从服务端恢复；途中 `systemctl restart anas-montage`，已完成的分析与规划不重做：相册描述的 AI Worker 调用次数与规划的轮数都不增加（[规格](../specs/montage-center.md#首版闭环实验-nas)第 2、3 步）。
- 成员在 VNAS 历史里打开“剪辑规划 · <项目名>”，说一句要求（如“开场太快了”），复盘记下；下一次规划的对话用上了它（[规划会话](../architecture/montage-planning-session.md#学习)）。
- 品杰一组：两个方案与第八版直连 Claude 的成片人工对比，记下差异（[规格](../specs/montage-center.md#剪辑行为迁移)）。
- 渲染时在相册播放一段需要转码的视频，播放不卡；记下 FFmpeg 切片的内存峰值（2026-11-20 到了 3 GiB 上限）。
- 配乐分析按[手册](enable-montage-music.md)第 5 步实测。

### 共享工作区

- 停止时结束 agent 的监听流（[调查](../investigations/2026-12-01-workspace-stop-held-by-mcp-listen-streams.md)）：至少一个 Claude Code 会话连着共享工作区时，升级或由设备所有者执行 `systemctl restart anas-workspace`。`journalctl -u anas-workspace` 中从 `Stopping` 到 `Stopped` 不到 1 秒，没有 `Failed with result`；`journalctl -u caddy` 在那一刻没有 `/api/v1/workspace/mcp` 的 `aborting with incomplete response`；重启后该会话仍能调用 `workspace_context`。

## 验证

每完成一节，记下日期、release、结论与证据位置（PR 评论、规格的验收证据或调查记录），再删掉这一节。

## 回滚或恢复

验收发现的缺陷按[调查模板](../investigations/_TEMPLATE.md)记录；需要回到上一个 release 时按[实机配置手册](provision-v1.0.1-experimental-storage.md#回滚)执行。

## 关联

- 规格：见各节链接与[规格索引](../specs/README.md)
- ADR：[0015](../adr/0015-take-docker-and-caddy-from-their-upstream-repositories.md)、[0022](../adr/0022-reach-shared-folders-only-as-the-app-identity.md)
- 调查：见各节链接
- [当前状态](../status/CURRENT.md)

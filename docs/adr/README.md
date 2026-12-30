# 架构决策记录

ADR 记录难以逆转、未来读者无法仅凭代码理解且存在真实权衡的决定。普通依赖升级、易撤销配置和实现细节不创建 ADR；用户作出的可以改回来的产品决定（默认值、阈值、范围、优先级）写[决定记录](../decisions/README.md)。同一个决定只写在一处，分界见[决定记录](../decisions/README.md#与-adr-的分界)。`proposed` 的 ADR 等用户接受，在下面的索引中标 `（proposed）`；[当前状态](../status/CURRENT.md#待用户决定)只链接本索引，不逐条列出。

## 索引

- [0001：产品服务和 Host Agent 使用 Go](0001-use-go-for-product-services.md)
- [0002：客户端产品接口使用 REST 和 OpenAPI](0002-use-rest-openapi-for-product-clients.md)
- [0003：Web 桌面使用 React 和 TypeScript](0003-use-react-typescript-for-web-desktop.md)
- [0004：只读 Host Agent 状态使用 Unix Socket 上的 HTTP/JSON](0004-use-http-json-over-unix-socket-for-host-state.md)（已被 0007、0008 修订）
- [0005：本地控制台使用单应用 Wayland Kiosk](0005-use-a-single-application-wayland-kiosk-for-the-local-console.md)
- [0006：相册使用受管图库与不可变内容对象](0006-use-a-managed-photo-library.md)
- [0007：基础存储使用单盘 Btrfs、SQLite 与类型化特权边界](0007-use-btrfs-sqlite-and-a-typed-privilege-boundary.md)
- [0008：统一 Linux 身份，以文件系统 ACL 作为唯一授权来源](0008-use-unified-linux-identities-and-filesystem-acls.md)（应用容器部分由 0022 修订）
- [0009：容器使用 Docker Engine 并经专用容器代理访问](0009-use-docker-engine-through-a-dedicated-container-agent.md)
- [0010：应用中心使用内置审查清单与安装策略](0010-vendor-a-reviewed-app-catalog-with-an-install-policy.md)（运行身份段落已被 0022 取代）
- [0011：相册以专用服务身份独占受管存储，并在 Catalog 中授权](0011-run-the-photo-library-as-a-dedicated-service-identity.md)
- [0012：局域网经 Caddy 以明文 HTTP 开放 Web 桌面（HTTPS 前的过渡）](0012-serve-the-web-desktop-on-the-lan-over-http-through-caddy.md)
- [0013：Docker 网络只从 A-NAS 指定的地址池分配](0013-allocate-docker-networks-from-an-a-nas-address-pool.md)
- [0014：屏保视频是系统盘上的长期媒体，不随 release 发布](0014-keep-screensaver-videos-as-system-disk-media-outside-releases.md)
- [0015：Docker 与 Caddy 用上游官方的软件包，最低能力由代码检查](0015-take-docker-and-caddy-from-their-upstream-repositories.md)
- [0016：相册 AI 随系统内置安装，设备不联网获取模型](0016-ship-photo-ai-as-a-built-in-offline-capability.md)
- [0017：影视中心经文件代理读取媒体，FFmpeg 在隔离 Worker 中运行](0017-run-the-media-center-through-the-file-broker.md)（proposed）
- [0018：音乐原地索引普通文件，经文件代理以成员身份读取](0018-index-music-in-place-through-the-file-broker.md)（proposed）
- [0019：上传经 tus 分片到达，写入文件代理以用户身份创建的临时文件](0019-resume-uploads-over-tus-with-broker-held-files.md)（proposed）
- [0020：系统日志经 Host Agent 的白名单 journal 查询读取](0020-read-service-logs-through-the-host-agent.md)（proposed）
- 0021：本机屏幕默认是 Web 桌面，可切换到 KDE Plasma 桌面模式（draft，没有 PR：2026-10-13 起只在开发机的本地分支 `claude/home-third-party-app-download-e6f0e6` 上（提交 `aa6c684`），没有推送；编号保留给它）
- [0022：应用容器只以应用身份接触共享空间](0022-reach-shared-folders-only-as-the-app-identity.md)（修订 0008 的应用容器实现，取代 0010 的运行身份段落）

- [0023：成员分享的固定副本由独立服务持有](0023-isolate-member-share-copies-in-a-dedicated-service.md)（proposed）

- [0024：AI 助手以每个账号一个沙箱中的 Hermes Agent 运行](0024-run-a-sandboxed-hermes-agent-per-member.md)（proposed）

- [0025：数据卷以 Btrfs 自带的多盘配置跨越多块硬盘](0025-span-the-data-volume-across-disks-with-btrfs-profiles.md)（修订 0007 的单盘限制）
- 0026：VNAS 经 NAS 上的 PAIR 节点使用家里电脑的算力（draft，[PR #196](https://github.com/zhongwater123/A-NAS/pull/196)）
- 0027：语音处理在云端转写与整理，声纹只在本机计算和保存（draft，[PR #203](https://github.com/zhongwater123/A-NAS/pull/203)）

- [0028：向量索引由所属服务各自的 Qdrant 实例承担，随时可从 Catalog 重建](0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md)（accepted；修订 0011 的数据位置：派生的向量索引放在系统盘）
- [0029：宝宝是档案而不是账号，频道照片存入共享图库，记录由家庭服务持有](0029-keep-the-baby-as-a-profile-and-channel-photos-in-the-shared-library.md)（proposed；决定 6：家庭服务另外持有家庭待办）

- [0030：网页搜索由随系统安装的 SearXNG 服务提供](0030-ship-web-search-as-a-built-in-searxng-service.md)（proposed）
- [0031：宿主机依赖由 A-NAS 自己的 Debian 软件包声明](0031-declare-host-dependencies-in-debian-packages.md)（proposed）
- [0032：经机房边缘服务器与 NAS 主动建立的隧道，从互联网开放 Web 桌面](0032-reach-the-web-desktop-from-the-internet-through-an-edge-relay.md)（proposed；修订 0012 的“只适用于可信内网”）
- [0033：照片文字的更正按内容对象存，修改记录对能看到照片的人公开](0033-keep-photo-text-corrections-per-content-object-with-a-change-log.md)（修订 2026-10-30 的 OCR 决定记录中“更正记入活动记录”一项）
- [0034：产品以签名软件源中的 Debian 软件包发布，设备以 systemd-sysupdate 双系统分区更新](0034-release-as-signed-debian-packages-and-update-devices-with-sysupdate.md)（接续 0031 决定 6）
- [0037：可移除模块以独立服务接入，A-NAS 只提供登录、转发与存储](0037-plug-removable-modules-in-as-separate-services.md)（proposed）
- [0038：剪辑中心以独立服务运行，素材、基础分析与成片归相册，经项目授权访问](0038-keep-montage-media-in-the-photo-library.md)（修订 0011 决定 4、0016 决定 4、0024 决定 3、8 与 10）
- [0039：剪辑中心出片后的二次编辑存为服务端的修改稿，改完另存新版本](0039-edit-montage-films-as-server-side-drafts-saved-as-new-versions.md)（superseded：2026-11-27 被 `videocut-center` 分支上的 [0041](https://github.com/zhongwater123/A-NAS/blob/videocut-center/docs/adr/0041-edit-venus-films-on-one-timeline-per-project.md) 取代；原修订剪辑中心规格的非目标）
- [0040：共享工作区以独立服务运行，页面在无来源的沙箱里展示，成员的 agent 凭 Agent令牌经 MCP 修改](0040-let-members-agents-edit-shared-pages-through-agent-tokens.md)（proposed；新增第五种路由姿态 agent）
- 0041：Venus 按 PRD v3 编辑：每个项目一条时间线，只撤一步，导出覆盖；成片存在项目里，删项目只删成片，原片留在相册（draft，PR #692：已合入 `videocut-center`，随剪辑中心合回 `main`）
- [0042：墨水屏凭家庭服务签发的设备令牌，经产品服务的 device 姿态只读自己的画面](0042-let-eink-screens-read-their-picture-with-device-tokens-the-family-service-keeps.md)（proposed；新增第六种路由姿态 device）

## 格式

文件名使用 `NNNN-short-title.md`。正文首先用一至三句话说明背景、决定和原因；只有确有价值时再增加状态、备选项或后果。状态行紧接标题、写在正文之前，以 proposed、accepted 或 superseded 开头；`make docs-check` 读这一行与索引的标记核对，状态行写在第一个小节之前的其他位置时报错。

新 ADR 取索引中最大的编号加一，占位的编号也算。ADR 写在分支上时，先以单独的文档 PR 在索引中占位：一行 `- NNNN：标题（draft，PR #N）`，不加链接；ADR 合并时把占位换成正式条目。`make docs-check` 在两篇 ADR 同号、同一编号占位两次，或编号已有 ADR 文件而占位还在时报错。

决定被替代时保留原文件，在顶部标记 `superseded` 并链接新 ADR。

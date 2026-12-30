# 相册技术设计

状态：M1 切片 1–6 已实现，切片 7 的本地部分已实现、实机闸门待做；M2 的切片 8、9、11、12 已实现（步骤见 [M2 实施方案](photo-ai.md)），切片 10 已按 [ADR 0016](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md) 实现为随系统内置安装；M3 的切片 13、14、18 已实现，15–17 未开始。模型 revision 与视觉 token 已按[校准报告](../research/photo-ai-label-calibration.md)冻结，资源参数待实机测量；搜索按向量排序并分两段，AI 标签只在 AI 聚合中展示、不参与搜索（[M2 实施方案](photo-ai.md#ai-聚合)）。部署与验收进度见[当前状态](../status/CURRENT.md)。

本设计落实[相册规格](../specs/photo-library.md)。受管图库的长期边界由 [ADR 0006](../adr/0006-use-a-managed-photo-library.md) 决定，相册服务的身份、存储位置与授权方式由 [ADR 0011](../adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md) 决定；模型与 Runtime 的候选证据见[本地照片 AI 研究](../research/photo-ai-model-runtime-selection.md)。

## 开发就绪结论

当前粒度足以实现目录、原图存储、导入、浏览、回收站、重复组、派生任务和 Fake AI Provider。这些能力只依赖已经确认的照片资产、图库归属、稳定 ID 与生命周期，不需要等待真实数据盘或最终模型。`internal/photos` 是与进程无关的库，开发模式由产品服务进程内运行，生产由相册服务进程运行。

以下事项作为发布闸门并行推进，不阻塞核心链路编码：

- 账号、会话、角色和管理员查看授权由 [ADR 0008](../adr/0008-use-unified-linux-identities-and-filesystem-acls.md) 提供，相册服务经 Host Agent 的会话查询接口（`internal/sessionlookup`）确认身份，照片资产权限由 Catalog Policy（`internal/photos/policy.go`）判定。
- 本地目录 Adapter、临时卷与系统测试只验证契约，不能替代 Experimental NAS 真实数据卷上的断盘和恢复验收（切片 7）。
- AI 模型已有基线候选，但质量、处理速度、峰值内存、温度和前台影响必须通过代表性图库基准后才能成为发布默认值。
- RAW、动态照片和视频的完整设备样本矩阵仍需扩充；动态照片与普通视频已实现的边界见[动态照片规格](../specs/photo-motion.md)与[相册视频规格](../specs/photo-video.md)。

## 组件与数据流

```text
Web 相册 / 文件管理图库投影
   │ 会话 Cookie + CSRF
   ▼
anas-api（a-nas）── 浏览器边界；转发 /api/v1/photos 与会话令牌
   │ UDS                          │ 导入来源：文件代理以用户本人身份打开，只读 fd
   ▼                              ▼
anas-photos（a-nas-photos）◄──────┘
   ├── 会话查询 ──► Host Agent（只返回账号、角色、状态与查看授权）
   ├── Policy（所有者、共享成员、上传者、管理员、查看授权）
   ├── SQLite Catalog ─┐
   ├── Object Store ───┼── 数据卷 photos 子卷（仅 a-nas-photos 可访问）
   ├── 媒体派生 ───────┘   缩略图、兼容预览、元数据；不等待空闲
   └── AI Job Coordinator
          │ UDS；只读 fd + 期望版本；不授予任何路径访问
          ▼
   AI Worker（Python，无数据卷权限、无网络）
          │ versioned result
          ▼
   Derived Result Store → 文本检索 / Exact Vector Search → Policy 过滤
```

`anas-photos` 中的 Photo Library Module 是权威写入边界。AI Worker 不能直接修改照片目录、权限、用户标签或原图，只能返回带版本的候选派生结果；Module 验证任务租约、照片资产状态与结果版本后再提交。只读 SMB/NFS 的发布方式尚未决定，见“开发切片”。

## 模块接口

`internal/photos` 由一个较深的 Module 封装以下 Implementation：

- `Import`：流式校验、计算内容哈希、持久化不可变原图，并原子创建照片资产和派生任务。
- `Get`、`Open`、`Thumbnail`、`Timeline`、`ListDirectory`：只接受调用方身份与稳定 ID，不接受调用方拼接的底层路径；列表按游标分页。
- `Update`、`Copy` 与目录的 `CreateDirectory`、`UpdateDirectory`、`DeleteDirectory`：实施虚拟组织与独立照片资产语义，改名与移动在一个事务中完成。
- `Trash`、`Restore`、`Purge`、`EmptyTrash`：实施图库与上传者权限、15 天期限和最后引用回收。
- M2 计划：`Search`、相册与加入相册，以及保存用户标签、AI 纠错和手工位置的用户元数据接口（切片 11），不与派生结果混写；人物名称随 M3 的人物库实现。

首版不为目录表、对象路径、SQLite、OpenVINO 或某个向量扩展建立公共 Interface。真正需要 Adapter 的边界只有外部环境或昂贵依赖：受管存储目录、媒体解码、AI Provider、时钟和 Policy。

### 资产可见性

Policy 在图库一级判定能否查看（`canView`）；在能查看的图库内，哪些照片资产可见由 Policy 的资产规则决定（[`policy.go`](../../internal/photos/policy.go) 的 `assetRules`）。每条规则只写一次，有两种读法：

- 列表用 `listedAssets` 给出的 SQL 条件：不在回收站，并满足约束调用方的每条规则。时间线、月份计数、相册及其计数与封面、用户标签、AI 聚合、目录、人物与人物的照片，以及搜索、找相似与以图搜图的候选都用它；排序后的结果在返回前按调用方的图库范围与同一条件回查，索引命中本身不构成授权。
- 单张照片用 `seesAsset`，在读出记录之后判定：详情、原图、视图、元数据与播放都经过它；回收站列表逐条判定。

两种读法由测试对照（[`video_test.go`](../../internal/photos/video_test.go) 的 `TestAssetRulesReadTheSameInListingsAndOnOneAsset`）。目前只有一条规则：助手看不到视频（`assistantSeesNoVideos`）。新增规则时只改 `assetRules`，列表与单张照片同时生效。

HEIC、动态照片和普通视频经 `photos.Options.Media` 使用隔离 FFmpeg Worker，双原件引用、原子提交、提取视频的存储取舍以及模型输入边界统一记录在[动态照片规格](../specs/photo-motion.md)，普通视频见下面的“视频”。

### 视频

普通视频是照片资产（[规格](../specs/photo-video.md)）：资产、内容对象、重复组、复制、相册、回收站与 Policy 都不区分照片和视频。区别只在内容对象上：

- **识别与导入**：暂存时按前 512 字节识别容器（ISO 媒体与 QuickTime、Matroska/WebM、AVI、MPEG-TS/M2TS），视频按 `MaxVideoBytes`（默认 4 GiB）计限。发布前由 FFmpeg Worker 的 `probe` 读出时长、第一条视频轨（尺寸、编码、像素格式、显示矩阵旋转）、第一条音轨的编码和录制时间，必须有可读的视频轨。尺寸按旋转转正后写入 `objects.width/height`，方向记为 1；读出的事实写入 Catalog 第 13 次迁移的 `videos(object_id, duration, info)`，随内容对象级联删除，复制与重复照片共用。
- **封面**：缩略图任务对视频对象调用 Worker 的 `frame`，取 `min(时长/10, 1)` 秒处的一帧，在那里取不到时取第一帧；FFmpeg 已按显示矩阵转正。查看器的 1600 px 封面按需渲染、不缓存，与 HEIC 预览相同。
- **AI 排除**：入队向量、检测、人脸（含按图库重新入队）的 SQL 都带 `notVideo` 条件，所以没有任何代码路径能为视频对象排 AI 任务；AI 进度不计视频对象，搜索只按名称与用户标签匹配视频、也不把它们计入“尚未识别完”，找相似对视频返回不存在；AI 聚合、聚合计数与找相似的候选明确排除视频，即使视频有了向量（例如将来覆盖视频的索引）也不出现。哪些内容对象参与本地 AI 只由一条规则决定（[`video.go`](../../internal/photos/video.go) 的 `inLocalAI`，以及已读出候选上的同名方法）：AI 任务入队、向量索引同步、AI 聚合、找相似与搜索的语义排序都用它，不各自判断视频。成员的 AI 助手（`Principal.Assistant`）看不到视频，这是 Policy 的资产规则（见下文“资产可见性”）。
- **播放**：`VideoPlayback` 按浏览器报告的能力（`caps`）决定直接播放、转封装或转码，规则与影视中心共用 [`internal/mediaplay`](../../internal/mediaplay/mediaplay.go)（[影视中心的播放](media-center.md#播放)）：相册把导入时读到的第一条音轨当作默认音轨，按 `video/3gpp` 标出 3GPP，没有画质与音轨选择，所以转码总是最高 1080 行、8000 kbps。直接播放读 `/video/original`（QuickTime 与 3GP 以 `video/mp4` 返回，浏览器按 MP4 播放），转换经 Worker 的 `stream` 生成分段 MP4，同时最多两路（`mediaplay.Conversions`），新请求最多等 4 秒，仍无空位时返回 `media_busy`。转换由请求持有，断开即取消。
- **前台活动**：播放中的视频在整个请求期间都算有人在用相册，结束后才开始 5 分钟静默计时；哪些请求算、哪些 AI 工作因此等待，见[门控与三类工作](photo-ai.md#门控与三类工作)。
- **回滚**：降级到第 12 次迁移前，必须先彻底删除所有视频资产（回收站清空），再删除 `videos` 表并把 `user_version` 设为 12；旧版本不认识视频对象，会把它们当作图片生成缩略图并排入 AI。

## 持久化与崩溃一致性

### 目录

首版目录、权限关系、回收站期限、任务、用户元数据和派生结果使用一个位于数据卷 `photos` 子卷的 SQLite 数据库。启用 WAL、外键和事务；不把该数据库放在 SMB/NFS 等网络文件系统，也不额外引入 PostgreSQL、Redis 或消息队列。Catalog 随原图一起备份和恢复，因此 schema 使用 `PRAGMA user_version` 版本化 migration，而不是其他模块的 `CREATE TABLE IF NOT EXISTS` 加补列方式。

关键身份分为：

- `library_id`：私有或共享图库。
- `asset_id`：用户可见照片资产的稳定 ID。
- `object_id`：原文件字节 SHA-256；只用于内部对象定位和完全重复判断。
- `derivation_id`：能力、模型摘要、预处理版本和 Pipeline 版本的组合。
- `job_id`：可租约、重试和幂等执行的派生任务。

### 原图提交

1. 在 `photos` 子卷的 `staging/` 流式写入并同时计算 SHA-256，不先把整个文件读入内存；写入过程中按块检查大小上限与容量保留，前 8 字节判定 JPEG/PNG。
2. 刷新文件后只读取图片头校验格式与[本机解码预算](../specs/photo-library.md)，再设为只读并以硬链接发布到 `objects/<2 位>/<2 位>/<SHA-256>`，随后刷新所在目录；同名对象已存在时直接复用，从不覆盖。HEIC/视频继续使用 FFmpeg Worker 的尺寸边界。
3. 在单个数据库事务中创建对象行与独立照片资产；重复组不单独存表，由同一图库内引用同一对象的未删除资产推导。
4. 发布对象与引用它的事务、清除最后一个引用与删除对象文件，都在同一把提交锁内成对完成，因此清除不会删掉刚被导入复用的对象。

打开 Catalog 前，如果数据库缺失或为零字节，先检查 `objects/`。其中已有文件时拒绝初始化，相册服务按原有流程等待重试。启动对账清理废弃的暂存文件和无记录的可重建派生文件。对于原件，只统计文件缺失和没有照片资产引用两种差异，保留原件及已有的对象记录。旧数据库看不到备份后的导入，单凭缺少引用无法区分它们与中断留下的文件。这些文件仍会占用空间，详见[恢复旧 Catalog 后误删原件](../investigations/2026-12-26-photo-catalog-restore.md)。

对象路径不是资源身份。备份和恢复必须同时覆盖对象、目录以及二者的校验清单。实现见 [`internal/photos`](../../internal/photos/photos.go)。

### 断点续传

行为见[规格](../specs/photo-library.md#断点续传)。

- **接口**：`photosapi` 用 tusd 的 `pkg/handler` 接 `/api/v1/photos/uploads`，与传输中心的 `/api/v1/uploads` 共用 [`internal/tusupload`](../../internal/tusupload/tusupload.go) 的协议设置与错误形状（[ADR 0019](../adr/0019-resume-uploads-over-tus-with-broker-held-files.md)）。相册服务在产品服务的套接字代理后面，看不到浏览器用的主机名和协议，所以上传地址（`Location`）只给路径，tus-js-client 按创建地址补全。
- **分片在哪**：`photos` 子卷的 `uploads/<id>.part`，不放 `staging/`：对账与重启会清掉不在写入中的 staging 文件，而等网络的上传要留着。已收到多少就是这个文件的长度，不另存偏移。
- **导入**：最后一个分片到达后，先把分片文件刷到磁盘（分片写入时不逐个刷新），再改名进 `staging/`，读一遍算 SHA-256、判格式、查大小上限（与流式写入共用一套检查），视频再经 FFmpeg Worker 读取，然后走单请求上传的同一条路径（实况 MOV 配对、导入资产）。新建的资产在建它的同一个事务里把上传记为 `done`，单独上传的实况 MOV 也在补全静态画面的同一个事务里记 `done` 与补全的照片，所以导入之后的步骤（重复提示）出错或服务恰好停止，都不会把已经改了图库的上传记成失败或 `interrupted`，网页也就不会让成员重传出一份重复（重发的 MOV 会成为一个独立视频）；只有复用已有资产这种不改图库的结果在导入之后单独记录；失败只改仍在 `importing` 的上传，记成 `internal_error` 时写一条带上传 ID 与原始错误的日志。收齐字节却仍在 `receiving` 的上传，在 `UploadStatus`（tus 的 HEAD 与网页的 GET 都经过它）里补调一次幂等的 `FinishUpload`：tusd 对偏移等于大小的上传不会再调它。目标图库或目录在导入前已不在时，删掉分片再记失败。导入在后台运行，全机同时最多 2 个（每个都要把原图再读一遍），`Close` 等它结束；途中停止的上传在下次打开 Catalog 时记为 `interrupted`，因为它的 staging 文件已被对账删除。字节收齐的上传在内存里排队等导入槽位（`importQueue`），排队时在 Catalog 里仍是 `receiving`：它照旧算进成员“64 个未完成上传”的上限，所以队列和它占着的分片文件与接收中的上传一样有界；排队不占 goroutine，槽位空出后按先后开始，排队时取消或过期的跳过。停服时队列丢掉，这些上传仍是收齐的 `receiving`，被询问时重新排队。
- **Catalog**：第 24 次迁移加 `uploads` 表（状态、结果资产、失败原因，按发起成员查）与 `assets.modified_ms`（原文件修改时间，Unix 毫秒），以及按图库、名称、修改时间查未删除资产的部分索引，带回滚。早期 #785 测试版把上传记为第 23 步；打开这种 Catalog 时按库内保存的回滚 SQL 识别，保留上传记录，在同一事务中补上节拍列并将两步的回滚编号对齐。`ExpireUploads` 随每小时的维护运行，删除过期的上传与不属于接收中或导入中上传的分片文件（导入中的上传在改名进 `staging/` 之前仍拥有它的分片）。有字节写入就刷新上传的活动时间，连接中途断开也算。开始上传时用一条语句同时数接收中的上传与插入新行，并发请求不会一起越过每人 64 个的上限。
- **回收丢下的上传**：`FinishUpload` 把一个上传排进导入后调 `reclaimAbandoned`，删掉同一成员同一个文件（名称、大小、修改时间）传到同一处（图库、目录、`venus_project_id`）、仍在 `receiving`、2 分钟（`abandonedAfter`，tus 会关掉静默一分钟的连接）没有分片到达的上传及其分片；字节已收齐等导入的跳过。查询先读完再逐个删（Catalog 只有一个连接），删前在 `writingMu` 内再判一次：有分片正在写入、或查询之后又有分片到达（`updated_at` 已刷新）的不删；删掉之后才开始的分片找不到上传，回答 404。分不清暂停和刷新后丢下，所以目录与作品也算进同一处：暂停中的上传只会被传到同一处的同一个文件回收（规格里写明会从头重传）。相册窗口的上传不带目录（都进图库根目录），要加入的相册只在网页上记，服务端看不到，所以那里换个相册仍算同一处；要区分就得把相册也存进 `uploads`，需要新迁移。它解决的是 #719 评审提出的问题：刷新后的网页找不回原来的上传，每个丢下的上传会占着分片（最多 4 GiB）和一个名额，等一天才过期。剪辑中心的上传在 videocut-center 上带续传指纹，刷新后能找回；只有同一作品又从头传完同一个文件时，才回收旧的那个。
- **剪辑中心的上传回执**：第 26 次迁移给 `uploads` 加 `venus_project_id`（作品 ID，非剪辑中心的上传为空）与按成员、作品、资产查已完成上传的部分索引，并建 `video_card_description_calls`（每次视频卡片描述调用的对象、卡片、身份、起止时间、耗时与是否重试；随对象删除，对象不再被剪辑引用时一并清掉；经授权套接字随授权资产的 `analysisMetrics` 报给剪辑中心）。第 27 次迁移建 `venus_upload_receipts`：带作品 ID 的上传导入完成时，与 `done` 在同一个事务里写一条回执（成员、作品、资产、文件名的 SHA-256、大小、修改时间、完成时间）。普通上传结果一周后被清掉，回执保留 30 天（`venusUploadReceiptRetention`，随每小时的 `ExpireUploads` 清理），剪辑中心经授权套接字据此判断一个素材是不是本作品自己传的；撤销作品授权或删除账号时一并删除。`venus_upload_receipt_epoch` 记下回执表建立的时间：没有回执时，比它更早、或早于 30 天的上传无从证明，查询回答“覆盖起点”而不是“没有传过”。两步都带回滚。剪辑中心早期预览把这两步记为第 25、26 步；打开这种 Catalog 时 `alignVenusReceiptSteps` 按库内保存的回滚 SQL 识别，改回第 26、27 步并补上第 25 步（位置标记），保留回执与原来的 epoch。版本 27 及以上不经过它。
- **网页**：相册窗口的跟进不随一次失败结束：传输中心重试后（`transferStore.reopened`）接着等它传完，再问导入结果、加入相册；问结果与加入相册的这段算作页面上未完成的工作（`transferStore.followUp`），关页面时提示；成员退出登录时中止，不再询问，也不再算作未完成。问结果用的模块级 `QueryClient` 调了 `mount()`：页面隐藏或离线时暂停的重试，要靠已挂载的 client 听到页面回来才会继续。创建上传时的 507 按“这个文件放不下”让这一个文件失败，分片时的 507 才让整个队列等空间。相册回答导入失败时，相册窗口调 `transferStore.refuse`，把队列里已完成的这一项改成失败并带上原因，清掉上传 ID，重试从头创建；重传也不会成功的原因（`lasting`）不给重试。导入成功、只是问结果或加入相册失败时，`refuse` 带一个 `redo`：队列里这一项同样记为失败，但字节算已送达，在传输中心或相册窗口重试都只运行 `redo`，让跟进用第一次拿到的结果（资产 ID）再加一次相册，不再创建上传。一起选中的实况照片对同理，重试只补加入相册。
- **查上传**：tus 的 HEAD 与 PATCH 先查上传。只有上传不存在或不是本人的才回答 404，tus-js-client 收到 404 会丢掉断点从头再传；读分片文件或 Catalog 的其他错误回答 500，客户端照常重试，故障恢复后沿用原上传 ID 与偏移。
- **复用**：带 `reuse` 的上传在提交锁内、发布对象之前按对象 ID 找图库里成员看得到的未删除资产，有就返回它；查找与建资产在同一把锁里，两段相同的内容同时传完也只建一个资产。

## 后台任务与资源隔离

`anas-photos` 的所有进程内完整图片解码共用一个可取消的槽位（已有依赖 `golang.org/x/sync/semaphore`），从解码前持有到缩放、裁剪、编码完成，覆盖缩略图、AI 预取、助手视图、图库外图片搜索和人脸/宠物头像。每次重新读取文件头检查[预算](../specs/photo-library.md)，因此历史原图也不能绕过。FFmpeg Worker 调用在槽位外进行，只在处理其返回的 JPEG 时进入槽位，避免等待外部 Worker 时阻塞本机解码。

相册服务单元设置 `GOMEMLIMIT=1GiB`，保留 `MemoryMax=2G`。前者是 Go GC 的软目标，不能代替像素预算和并发限制；硬上限还要容纳 SQLite、映射文件和 Go 之外的内存。单次像素预算与串行渲染为缩放中间图和索引留出余量；这不是对任意规模图库或无限并发 HTTP 输入的总 RSS 承诺。超限图片不进入完整解码，历史派生任务按 `undecodable` 永久失败。等待槽位取消遵循原任务退回规则。

SQLite 任务表保存输入、派生版本（如 `thumbnail/v1`）、状态、尝试次数、`lease_until`、下次可执行时间和稳定错误类别。Worker 以短租约领取单张、单能力任务；重复执行由唯一约束收敛为同一当前结果。只依赖原图字节的派生（缩略图、基础元数据，以及未来的 Embedding）以 `(object_id, derivation)` 为键，副本与重复照片共用；依赖图库设置或用户数据的派生才以照片资产为键。派生文件位于 `derived/<派生版本>/`，与原图分开统计和清除；最后一个引用被清除时随原图一起删除。

任务分为两类，共用同一张表和租约语义：

- **媒体任务**：缩略图、兼容预览和基础元数据，由 `anas-photos` 在上传后立即执行，不等待空闲条件，也不依赖 AI Worker；低优先级由 `anas-photos.service` 的 `CPUWeight=20` 与 `IOWeight=20` 实现，只在争用时让出 CPU 与磁盘。`IOWeight` 只在 BFQ 或 `io.cost` 下生效，实验 NAS 数据盘的 `mq-deadline` 下不起作用（[调查](../investigations/2026-10-13-idle-detection-used-one-core.md)）。尺寸、EXIF 方向与拍摄时间在导入时只读文件头获得：尺寸用 Go 标准库 `image.DecodeConfig`，EXIF 用 [imagemeta](https://github.com/evanoberholster/imagemeta)（MIT，同时覆盖后续的 HEIC 与常见 RAW）；无时区偏移的拍摄时间按 NAS 本地时区解释。JPEG/PNG 缩略图用 [imaging](https://github.com/disintegration/imaging)（MIT，纯 Go）先缩放后按方向转正，再合成白底编码为 JPEG；像素上限在导入时已检查。HEIC、RAW 和视频依赖的 C 解码器（libheif、FFmpeg 等）在无网络、受内存限制的子进程中运行。媒体任务未完成或失败时，JPEG/PNG 直接显示原图。进程内解码的 panic 按 `undecodable` 记为永久失败；每次领取都计入尝试次数，租约连续 3 次到期（例如解码反复拖垮进程）后任务以 `interrupted` 失败，不再无限重领。
  - **经 FFmpeg Worker 解码的任务**（HEIC 与视频的缩略图、HEIC 的检测输入）是后台工作，Worker 忙时排队等待（[准入与失败](media-center.md#准入与失败)），失败按 AI Worker 的规则分类（[`decodeFailure`](../../internal/photos/jobs.go)）：Worker 没有接下输入（不在、被 systemd 丢弃、没有解码器）时任务退回、不计次数，1 分钟后再试，不拿每个任务立即去试；缩略图循环等待导入唤醒或原有轮询时，仍可处理已识别且不用 FFmpeg 的 JPEG、PNG。Worker 接下后中途停止记 `interrupted`、超时记 `io`，各计一次，3 次后失败；读不了记 `undecodable`。停止服务时，正在执行的任务带着尝试次数退回原位。此前这三种环境错误都记 `io`，Worker 几分钟不可用就会让期间导入的照片永久没有缩略图、向量、检测与人脸（[调查](../investigations/2026-10-21-media-worker-shared-budget.md)）。
- **AI 任务**：Embedding、标签、人脸和描述，只由 AI Worker 执行并遵守下述空闲与资源策略。
  - **AI Job Coordinator** 是 [`aiRunner`](../../internal/photos/airunner.go)，`RunAI` 与 `ProcessAIJob` 是它的入口。它一轮处理一项，并在自己的锁下保存各轮共用的状态：上次观察到的进度、已为哪些模型重新排队过旧结果、Worker 是否可能仍加载着检测器、检测时预先渲染的下一张，以及上次聚类后存下的扫描数。导出的 `ProcessAIJob` 可以同时运行（[#193](https://github.com/zhongwater123/A-NAS/issues/193)）。领取任务、保存结果与记录失败等目录操作仍属于相册 Module。

启动恢复：每次打开相册库、在任务循环开始前，`RecoverJobs` 让崩溃或断电遗留的 `running` 任务立即重新排队，而不是等租约到期，并保留已计的次数，所以反复拖垮进程的原图仍以 `interrupted` 结束、不会在重启间无限重试；`io` 失败的任务（存储错误、Worker 超时，以及修复前被 Worker 缺席记为 `io` 的任务）重新获得 3 次尝试，因为写满的磁盘或过忙的设备此时可能已恢复。`interrupted` 不重新排队。

默认执行策略（M1 时的设计；现在门控怎样对待各类工作，见[门控与三类工作](photo-ai.md#门控与三类工作)）：

- 连续 5 分钟无前台活动后才领取新任务，并发 1，每次只让一个模型族常驻（2026-10-13 起改为按需加载、用完即放，见[物体检测的资源策略](photo-objects.md#资源策略)）。前台活动来自相册与文件 API 的用户请求（不含状态栏等定时轮询）；SMB 传输不经过产品服务，因此同时参考 Host Agent 的磁盘与网络吞吐。
- 检测到上传、下载、播放、交互、内存压力、I/O 压力或温度上限后立即停止领取新任务；已经开始的单张原子推理允许完成。
- 初始 systemd 预算为 `CPUQuota=200%`、`MemoryHigh=2G`、`MemoryMax=3G`、低 CPU/I/O 优先级；这些是安全起点，不是实机结论。按 2026-10-13 的[决定](../decisions/2026-10-13-ai-uses-idle-capacity.md)，闲时有多少资源就用多少，始终留出余量，用户有突发请求时正确释放；随切片 18 改为按核数减 2 的线程与上限、按需加载与卸载、可取消的检测任务；内存也不再有固定预算（[决定](../decisions/2026-10-28-ai-memory-headroom.md)）：后台任务加载模型前确认加载后仍余 1 GiB，`MemoryMax` 只防失控（[资源策略](photo-objects.md#资源策略)）。
- OOM、进程退出和重启只会让任务重试（重启后由启动恢复立即重新排队，否则等租约到期），不得影响原图与基础相册。

## AI 模型基线

模型名称属于可升级配置，不进入产品 API。首版候选如下：

| 能力 | 首选基线 | 选择理由 | 冻结条件 |
|---|---|---|---|
| 中文语义向量与开放标签 | 已选定 Google EmbeddingGemma 2 全模态 740M 官方 LiteRT 包（2026-10-09 决定） | Google DeepMind 于 2026-10-06 发布、支持 100+ 语言，许可待核对（见 [M2 实施方案](photo-ai.md)）；全模态包约 485 MB，440M 文本+视觉包约 388 MB，官方列出图片检索与图片分类用途；零样本标签依赖图文同一向量空间的相似度，官方未给出中文图文指标 | 作为首个集成目标；中文家庭照片质量、Debian x86 Runtime、RSS、查询延迟与吞吐达标后冻结为发行默认；发布过新必须保留回退 |
| 人脸检测与聚类向量 | Open Model Zoo `face-detection-retail-0004` + `landmarks-regression-retail-0009` + `face-reidentification-retail-0095` | 三段均有 Apache-2.0 模型清单、模型很小并直接运行于 OpenVINO；[实施方案](photo-people.md)改用运行环境已有的 OpenCV 与 ONNX Runtime 运行候选模型（YuNet 检测，SFace 或 AuraFace 向量，由评估决定），本组合降为回退 | 在家庭合照、侧脸、儿童成长和误合并样本上校准阈值；不满足质量则不默认发布 |
| 按需中文描述 | 高置信标签、时间和地点的可追溯结构化摘要 | 无需常驻 VLM，中文稳定，可逐项说明事实来源并避免把幻觉写入检索事实 | 小型可商用 VLM 通过中文质量、内存（目标 NAS 上加载后仍留 1 GiB 余量）和响应时间基准后，才能替换为自由生成 Provider |

（2026-10-10 起标签只以 AI 聚合呈现、不参与搜索，见 [M2 实施方案“AI 聚合”](photo-ai.md#ai-聚合)。）图文 Embedding 模型不直接输出固定类别。系统维护版本化中文标签词表，为每个标签预计算文本向量，按标签独立校准阈值，只展示超过阈值的少量候选；不能用一个全局阈值承诺识别所有物体。“猫”“电动车”“3D 打印机”即使没有形成可见标签，仍可通过文本与图片向量相似度参与语义搜索。

Google EmbeddingGemma 2 已选定为首个集成目标：它在本设计更新前一天发布，支持中文在内的 100+ 语言；2026-10-09 决定使用包含音频编码器的全模态 740M 包；其规模与官方本地 CPU 定位都比 2B/3B 候选更符合 8 GB NAS。但“适合消费硬件”不等于已经在 Debian 13 x86 上通过 A-NAS 门禁；官方跨平台量化内存数字也不能代替本机加载、吞吐和长时间运行实测。因此 SigLIP2 Base 保留为成熟回退，EmbeddingGemma 2 通过门禁后才冻结为发行默认。

Qwen3-VL-Embedding-2B 继续作为有官方 OpenVINO INT4 路线的成熟质量与 Runtime 对照。腾讯微信视觉团队于 2026-08 发布的 WeMM-Embedding-2B 基于 Qwen3.5，并报告了高于 Qwen3-VL-Embedding-2B 的 MMEB-v2 结果，但模型仓库实际标为约 3B、BF16 权重约 5.44 GB，官方示例以 CUDA 为主，尚无适合本项目的 x86 CPU 量化交付路线，所以只在开发机上定义新一代质量上限，不要求安装到目标 NAS。Chinese-CLIP RN50 只保留为轻量中文对照。

人脸向量与聚类结果属于派生数据；人物实体、用户命名和人工合并/拆分是用户数据。重新聚类只能提出关联，不能删除或改写已经确认的人物名称。首个开发切片先保存稳定 `face_occurrence_id` 和向量，聚类算法在样本基准后冻结。

生成式 VLM 不进入 8 GB 设备的首版默认后台队列。它的推理成本与自由生成长度相关，且会引入幻觉、中文质量与模型许可问题；这与只做一次固定维度向量或小分类模型不是同一资源级别。

## Runtime 与进程边界

- Go 相册服务 `anas-photos` 负责所有权威状态、权限、任务租约、结果提交和检索组合；`anas-api` 只承担浏览器边界与转发。
- 成员的 AI 助手不经 `anas-api`，也没有会话：它沙箱中的 MCP 服务以成员本人的 UID 连接相册服务的助手套接字（`ANAS_PHOTOS_ASSISTANT_SOCKET`，未设置时关闭），相册服务按内核给出的对端 UID 经 Host Agent 的 `/v1/accounts/resolve-uid` 确认在用账号，构造带助手标记的只读 `Principal`：只看本人私有图库与共享图库，不带管理员身份与查看授权，不创建私有图库；这个套接字对所有 UID 开放，所以相册服务只在它所在的目录私有于自己时才打开它，由 systemd 只绑定进助手沙箱；Host Agent 的按 UID 查询也默认关闭（`ANAS_PHOTO_ASSISTANT_LOOKUP=1` 才提供）。这个套接字只开放助手工具用到的读取路由，原图与缩略图在服务层也对助手拒绝（`internal/photoservice/assistant.go`，[ADR 0024](../adr/0024-run-a-sandboxed-hermes-agent-per-member.md) 决定 6）；画面只以视图离开（`GET /assets/{id}/view`，`internal/photos/view.go`）：从像素重新编码、最长边不超过 1600 像素、不带原图元数据的 JPEG，供成员要求时交给模型去看；元数据按需从原图读出（`GET /assets/{id}/metadata`，`internal/photos/photometadata.go`）：EXIF 的全部标签与相机记下的拍摄位置，成员与助手都只能读自己看得到的照片的。
- 剪辑中心经项目授权读成员的视频（ADR 0038 决定 3，见[剪辑中心实施方案](montage-center.md#项目授权)；[`internal/photoservice/grants.go`](../../internal/photoservice/grants.go)、[`internal/photos/grants.go`](../../internal/photos/grants.go)）：
  - **套接字**：systemd 的 `anas-photos-grants.socket` 只给剪辑服务的账号（0600，属主 `a-nas-montage`），以 `grants` 之名交给相册服务；相册服务再核对对端 UID 是 31003。协议是 `unixmsg`，请求与回答的类型在 `internal/photosapi/grants.go`，原片的只读描述符随 `open` 的回答传出。这个套接字上的请求哪些算有人在用相册，见[门控与三类工作](photo-ai.md#门控与三类工作)。
    - 一次接受连接失败（如描述符用尽）只退避重试，不让相册服务退出；停止时先等进行中的授权请求答完再关 Catalog，每个请求连同对 Host Agent 的调用至多两分钟。
    - 套接字随相册服务启动（服务单元的 `Wants=`），安装脚本不单独重启它：相册服务在运行时 systemd 拒绝启动它，而助手的套接字随时可能把相册服务拉起来。升级或回滚前，旧版本的 `prerm` 停下它，回到没有它的版本时不留下没人读的监听。
  - **授权身份**：每次按授权主人构造带 `Grant` 标记的 `Principal`：看得到视频、能开原片，只能往主人的私有图库导入（`canImport`），建相册、建目录、复制等其他新增与修改一律拒绝，不带管理员身份与查看授权。登记凭这次请求转发来的会话认人；之后的查询、开原片与去掉资产都按授权主人现在是否在用（Host Agent 的在用成员列表）重新判断：主人停用时回答 `owner_inactive`，与授权已撤销或不存在的 `grant_not_found` 分开，剪辑中心据此等账号恢复而不放弃项目。
  - **登记**：每个资产都必须是主人看得到、不在回收站的视频；不存在、看不见、在回收站与不是视频四种情况回答相同，一次最多 500 个。以 `(主人, 项目)` 为幂等键。
  - **列表**：`list` 只列未撤销的授权，按授权 ID 分页，每页至多 200 个（`GrantListPage`），项目 ID 再长、再需转义，一页也在 256 KiB 的消息上限以内；客户端 `List` 逐页取完。
  - **Catalog**：第 17 次迁移加 `montage_grants` 与 `montage_grant_assets`，带回滚；资产被彻底删除时随之离开授权，撤销时授权的资产行一并删除，只留带标记的授权行，使同一项目不能再登记；主人的账号删除时授权一并删除。
- Python AI Worker 负责模型预处理与推理，通过只在本机可用的窄协议接受 `capability`、经 `SCM_RIGHTS` 传入的只读文件描述符和期望版本，返回结构化结果。Worker 使用独立系统身份，systemd 起始约束为无网络（`PrivateNetwork=yes`）、不可访问数据卷、`MemoryMax=3G`、`CPUQuota=200%` 与低 CPU/I/O 优先级；现行单元的内存与 CPU 限制见[相册本地 AI](photo-ai.md#ai-workeranas-ai)（切片 18 起 CPU 上限为逻辑核数减 2，2026-10-28 起内存不设固定预算）。
- AI 随系统内置安装、默认开启，设备不联网获取模型（[ADR 0016](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)）：Worker 的 Python 依赖以锁定哈希的离线 wheel、模型文件连同来源、许可证、SHA-256 与预处理版本清单随发行制品交付，按内容各存一份并由 release 引用。Worker 不可用时基础相册不受影响。
- EmbeddingGemma 2 的全模态 740M 官方 LiteRT 包经 MediaPipe Universal Embedder 运行（LiteRT-LM 自身的 Python API 没有向量接口，见 [M2 实施方案](photo-ai.md)），并用 Transformers/Sentence Transformers 结果抽样核对量化正确性；人脸模型优先使用 OpenVINO CPU Provider。OCR 于 2026-10-09 决定不做，2026-10-19 决定恢复，方案另写（[模型评估](../research/photo-ocr-model-evaluation.md)）。UHD 730 仅作为后续实机对照，不把 GPU 驱动可用性作为首版前提。
- Debian 13 不在当前 OpenVINO 官方支持发行版列表中，因此必须在目标系统完成离线安装、模型加载、连续运行和服务重启测试；失败时回退 ONNX Runtime CPU，不能让 Runtime 兼容性阻塞基础相册。
- 模型文件必须随清单记录来源、许可证、SHA-256、预处理版本与输出 schema；安装后离线运行，不在推理时访问互联网。

## 搜索设计

结构化查询、文件名、用户标签和 AI 标签使用 SQLite 与 FTS5。语义向量按 `derivation_id` 分代保存在 Catalog 中，Catalog 是它们唯一的事实源；在 20,000 张照片基线下，首版把当前代归一化向量加载到进程内，针对调用方有权访问的图库执行精确余弦扫描。

以 768 维 `float32` 估算，20,000 个图片向量原始数据约 59 MiB；即使候选使用 2,048 维也约 156 MiB，仍适合以简单、可校验的精确索引起步。模型进程内存而不是向量表大小才是 8 GB 设备的主要约束。2026-10-26 起向量另外同步到相册服务独占的 Qdrant 向量索引（[ADR 0028](../adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md)、[技术设计](vector-index.md)）：引入它是为了视频分段与文件分块，相册先只做影子比对（Experimental NAS 上 53 次全部一致），2026-11-06 起排序从索引读：索引选出候选，再按 Catalog 的向量精确打分，结果与精确扫描相同。切换的理由是内存与重建边界，不是速度：向量不再常驻相册服务的内存，Experimental NAS 也将载入更多数据（[读路径](vector-index.md#读路径)）。

排序先列名称与用户标签的匹配，再按语义分数排列其余照片，并分为“最接近”与“相关度较低”两段（[M2 实施方案](photo-ai.md#语义搜索)）；时间、地点与人物条件在对应能力实现后从查询中解析并过滤。Policy 必须在候选生成前约束图库范围，并在返回前再次验证资产可见性，索引命中本身不构成授权。

FTS5 在搜索切片中按实测决定是否采用：`mattn/go-sqlite3` 需要在所有构建、测试与 vet 目标中加入 `sqlite_fts5` 构建标签；默认 `unicode61` 分词不切分中文，`trigram` 又无法匹配“猫”“海边”这类一至两个字的查询。标签使用独立的关系表精确匹配；文件名在 2 万张规模下可以先用 Go 侧中文二元切分或直接扫描，延迟不达标时再引入 FTS5。

## 开发切片

按三个可分别验收的里程碑推进。M1 不含 AI，可以独立发布；相册代码以已合并的 ADR 0008 为基线。

**M1 基础相册（JPEG/PNG）**

1. **Catalog**：图库、资产、对象引用、重复组、虚拟目录和回收站；版本化 migration 与 Policy 表格测试（所有者、其他成员、管理员、持有查看授权的管理员 × 私有图库、共享图库中自己或他人上传的照片 × 各操作）。
2. **Managed storage**：流式导入、staging 刷新后原子发布并刷新目录、内容对象复用、崩溃对账、容量保护（沿用文件服务“保留 5% 且至少 10 GiB”）、故障注入测试和临时目录 Adapter；不依赖真实数据盘。
3. **媒体派生与任务表**：缩略图、EXIF 方向与基础元数据，以及后续 AI 共用的持久任务、租约与派生版本。
4. **Read path 与 Web**：列表、原图读取（Range）、缩略图、虚拟目录、共享图库复制、回收站与 15 天到期清除 API；更新 OpenAPI 并补充相册路由的契约测试；单文件上限 256 MiB（见规格）；Web 桌面启用现有“相册”入口。`internal/photosapi` 不自行认证，只信任包装它的一方放入的 `photos.Principal`：开发模式下产品服务从会话构造并检查 CSRF；切片 5 起由相册服务经 Host Agent 会话查询构造。原图与缩略图以 `private, no-cache` 返回，访问结束后浏览器必须重新验证；验证器是强 ETag（原图为内容哈希，缩略图另含派生版本），不用导入时间。目录列表与时间线一样按游标分页。
5. **服务化与部署**：`anas-photos` 进程与 systemd 单元、`a-nas-photos` 固定身份、Host Agent 创建 `photos` 子卷并修复漂移、会话查询接口、`anas-api` 转发、`make ops-check` 与部署手册。实现要点：
   - 相册服务是同一 `anas-api` 二进制的 `photo-service` 子命令，由 `anas-photos.service` 以 `a-nas-photos` 运行，因此发布制品仍只校验两个二进制；拒绝以 root 运行。
   - 安装器以固定 UID/GID 31000 创建 `a-nas-photos`，不接管已被占用的名称或 ID；Host Agent 只在该账号存在时创建 `photos` 子卷。存储区修复与空间对账分开执行：账号冲突等失败只记录 `photo store repair failed` 并让相册不可用，不阻止 Host Agent 启动，也不影响空间、账号与查看授权。
   - 相册服务在 `/run/a-nas-photos/photos.sock`（`0660`，目录 `0750`）提供相册 API；产品服务账号属于 `a-nas-photos` 组，只能连接该套接字，进不了存储区。
   - 产品服务在浏览器边界检查 Cookie 与 CSRF，转发时去掉 Cookie，只附带会话令牌头；相册服务把令牌交给 Host Agent 的 `/run/a-nas-sessions/photos.sock` 换取账号、角色和是否需要改密，不读取 `control.db`。
   - 存储区未就绪（数据卷未挂载或 `photos` 尚未创建）时相册服务只回答 `photos_unavailable`，从不自行创建目录；就绪后再打开 Catalog 并启动缩略图任务、对账与回收站到期。
   - 部署与回滚见[启用相册服务](../runbooks/enable-photo-service.md)。
6. **多用户权限**：私有图库管理员查看、共享图库上传者与管理员权限、跨成员重复提示，以及列表、缩略图、计数和错误信息的泄漏测试。实现要点：
   - 查看授权与个人空间共用 `viewing_grants` 表，以 `scope` 区分 `space` 与 `library`。私有图库授权不调用 Host Agent 改 ACL。
   - Host Agent 的会话查询把管理员未过期的私有图库授权随身份一起返回，相册服务据此构造只读 `Principal`；开发模式由产品服务直接读取同一张表。
   - 图库记录所有者用户名（migration 3），供查看横幅与跨成员重复提示使用。
7. **M1 实机闸门**：真实数据卷上的强制终止与断电对账、卷离线、容量不足，以及 4 名成员、20,000 张合成照片的列表与权限性能；实机步骤见[验收相册 M1](../runbooks/accept-photo-library-m1.md)。实现要点：
   - 相册服务运行期间按存储检查的同一间隔（2 秒）复查存储区：数据卷离线、只读（Btrfs 遇到设备错误后会自行转为只读）或路径指向另一个目录（卷被重新挂载）时，立即改为回答 `photos_unavailable`，停止后台任务并关闭 Catalog，记录 `photo store lost`；存储区恢复后重新打开 Catalog，并经启动对账清理中断留下的内容。已打开的 Catalog 锚定在原目录上，路径失效后也不会写到系统盘。
   - 本地冒烟在 device-mapper 设备上的 Btrfs 中以 `error` 目标注入磁盘故障，并覆盖懒卸载后重新挂载与上传中途强制终止相册服务；导入中途卷满由 Module 测试覆盖，拒绝后不留下 staging、对象或照片资产。断电与真实热拔插只能实机完成。
   - 20,000 张的实机规模与缩略图积压测试于 2026-10-08 决定暂缓，先跑通整体闭环；本地基线保留为可选测试，供恢复该闸门时使用。规模基线 `TestScaleBaseline` 经真实导入路径写入 4 个私有图库与共享图库各 4,000 张（共 20,000 张，含跨成员重复、目录与回收站），再计时桌面会发出的读取。2026-10-08 在开发机（14 核、WSL2）上所有读取的中位数都在 4 ms 内：时间线首页 0.9 ms、第 21 页 1.5 ms，根目录列表首页 3.2 ms（按名称排序整个根目录，是最慢的路径，暂不需要新索引），回收站 0.7 ms；导入 6.1 ms/张。读取不是瓶颈，实机要测的是 HDD 上的导入速率和缩略图积压：`TestScaleThumbnailCost` 中一张 12 MP JPEG 的缩略图在开发机上需 160 ms，20,000 张约 53 分钟，i3-12100 且 `CPUWeight=20` 时预计数倍于此。

**M2 本地 AI 检索**

实施方案见[相册本地 AI（M2）](photo-ai.md)；开发期只在开发机验证，以 PR 提交，部署包含 AI 的版本到 Experimental NAS 另行确认。

8. **AI contract**：Worker 协议与描述符传递、Fake AI Provider、空闲与资源门控，以及“AI 停止、崩溃或积压”时的基础相册测试；可与切片 3 并行。
9. **Model benchmark**：先在开发机的 Debian 13 环境中经 MediaPipe Universal Embedder 完成模型离线加载、编码、RSS 与延迟冒烟测试，再用公开中文标注数据集设定标签初始阈值并冻结模型清单；实机数字在部署后补充。家庭照片的人工标注暂缓，见“模型基准与发布门槛”。
10. **Worker 内置打包**：离线依赖、按内容存放的模型与运行环境、安装器与 systemd 沙箱，以及证明 Worker 无法联网的系统测试（[ADR 0016](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)）。
11. **相册与用户元数据**：相册实体与加入相册（同一图库内引用照片资产，跨图库时先复制；2026-10-09 决定），以及用户标签、AI 纠错和手工位置的 migration、Policy、API 与 Web；人工人物名称随切片 13 的人物库实现。2026-10-08 从 M1 移出：基础相册不依赖它们，而用户标签与 AI 纠错首先服务于检索。
12. **Search**：精确向量检索、用户标签与名称匹配、两段式结果、Policy 前后过滤（受控中文标签 2026-10-10 起暂停）。

**M3 人物、格式、导入与发布**

13. 人脸 occurrence 与分图库人物库，猫和狗按个体并入人物库；实施方案见[相册人物与宠物](photo-people.md)（已实现）。
14. HEIC 与动态照片的导入、预览、短片播放和静态 AI 输入已实现，见[规格](../specs/photo-motion.md)；普通视频的导入、封面与播放已实现（2026-10-19，[规格](../specs/photo-video.md)，见上文“视频”）；GIF 与 RAW 仍待实现。
15. 从个人空间或共享文件夹导入（经文件代理以用户身份传入描述符）与 USB 导入。
16. 文件管理图库投影与只读 SMB/NFS；后者的发布方式需另行决策。
17. 账号删除时的图库转移、导出与待删除，私有图库 AI 开关与派生数据清除，备份恢复，以及 4 名成员、20,000 张照片、2,000 个视频的完整验收。
18. 物体检测、混合检索与以图搜图：D-FINE Objects365 检测、按物体词占比融合的文搜图、“检测到 / 没有检测到”分段与“找相似”（[实施方案](photo-objects.md)，2026-10-13 确认）。

USB 存储识别与挂载、账号删除和备份目前都不是已有产品能力，作为独立前置工作推进；它们未完成时，切片 15 的 USB 部分与切片 17 只能交付不依赖它们的部分。

## 模型基准与发布门槛

基准集使用至少 1,000 张具有授权的代表性家庭照片，并保留不参与阈值调节的独立测试集；至少包含 100 条中文自然语言查询、常见物体与场景标签真值、含中文文字照片以及同人跨年龄/姿态的人脸样本。

家庭照片的人工标注暂缓。在其完成前：

- 资源与前台影响指标（吞吐、峰值 RSS、温度、前台 API p95）使用无需标注的照片在实验 NAS 上测量。
- 中文检索与标签质量先用公开中文图文数据集（如 COCO-CN、Flickr30K-CN 及带中文类别名的 ImageNet）评估，并据此设定每个标签的初始阈值；这些数据只在开发机使用，不随发行包分发，使用前逐一核对许可。公开数据与家庭照片存在领域差异，词表中公开数据未覆盖的标签（如“3D 打印机”）不展示为 AI 标签，只参与语义检索。
- AI 标签按保守规则展示：只显示超过初始阈值、且与次优标签拉开差距的少量候选，并始终标明来源与置信度；语义检索按相似度排序，不依赖阈值。
- 本节的家庭照片质量门禁保持未通过状态，不以公开数据集结果代替。

必须记录：

- 语义检索 `Recall@10`、人工可接受率和典型失败查询。
- 每个可见 AI 标签的 precision/recall 与独立阈值，重点控制错误标签展示率。
- 人脸漏检、误检、同人拆分和异人误合并；误合并权重高于漏合并。
- 单张与整库照片/分钟、首轮建库时间、Worker 峰值 RSS、CPU、I/O、温度与功耗。
- Worker 空闲、运行、停止领取任务和完成当前原子任务时的前台 API p95 延迟。

目标 NAS 的部署门禁按 EmbeddingGemma 2、Qwen3-VL-Embedding-2B、SigLIP2 Base、Chinese-CLIP RN50 的顺序验证；开发机资源允许时另跑 WeMM-Embedding-2B BF16，定义中文质量上限但不把它当作 8 GB 部署候选。任何候选只要许可证不能确认、峰值内存在目标 NAS 上放不下（加载后不足 1 GiB 余量）、导致前台明显卡顿或中文质量不达标，就不成为默认模型；功能可以显示为等待兼容模型，而不是降低基础相册可靠性。

## 关联

- [进程内解码内存调查](../investigations/2026-10-26-photo-decode-memory-budget.md)；[预算与共享槽位](../../internal/photos/imagedecode.go)、[回归测试](../../internal/photos/imagedecode_test.go)
- [动态照片规格与实现](../specs/photo-motion.md)
- [相册视频规格](../specs/photo-video.md)；代码：[`video.go`](../../internal/photos/video.go)、[`photosapi/video.go`](../../internal/photosapi/video.go)、与影视中心共用的播放规则 [`internal/mediaplay`](../../internal/mediaplay/mediaplay.go)

- [架构总览](OVERVIEW.md)
- [相册规格](../specs/photo-library.md)
- [受管图库 ADR](../adr/0006-use-a-managed-photo-library.md)
- [相册服务身份与 Catalog 授权 ADR](../adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md)
- [AI 随系统内置安装 ADR](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)
- [统一身份与文件授权规格](../specs/unified-identity-and-file-acl.md)
- [本地照片 AI 模型与 Runtime 研究](../research/photo-ai-model-runtime-selection.md)
- [领域语言](../../CONTEXT.md)
- 代码：[`internal/photos`](../../internal/photos/photos.go)；Policy 见 [`policy.go`](../../internal/photos/policy.go)，缩略图任务见 [`jobs.go`](../../internal/photos/jobs.go)，崩溃对账见 [`reconcile.go`](../../internal/photos/reconcile.go)；接口见 [`internal/photosapi`](../../internal/photosapi/handler.go) 与 [`api/openapi.yaml`](../../api/openapi.yaml)
- 断点续传：[`uploads.go`](../../internal/photos/uploads.go)、[`photosapi/uploads.go`](../../internal/photosapi/uploads.go)、[`internal/tusupload`](../../internal/tusupload/tusupload.go)、网页的[上传队列](../../web/src/transfers/store.ts)与[相册上传](../../web/src/photos/uploads.tsx)；测试 [`uploads_test.go`](../../internal/photos/uploads_test.go)、[`photosapi/uploads_test.go`](../../internal/photosapi/uploads_test.go)
- 测试：[权限矩阵](../../internal/photos/policy_test.go)、[生命周期](../../internal/photos/service_test.go)、[缩略图与 EXIF](../../internal/photos/media_test.go)、[迁移](../../internal/photos/migrate_test.go)、[崩溃对账](../../internal/photos/reconcile_test.go)、[跨成员泄漏与重复提示](../../internal/photos/leak_test.go)、[API](../../internal/photosapi/handler_test.go)、[端到端冒烟](../../scripts/smoke-photo-service.sh)

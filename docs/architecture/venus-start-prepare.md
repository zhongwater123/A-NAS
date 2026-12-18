# Venus 开始页与准备页的技术设计

状态：draft
更新时间：2026-12-04

行为与验收见[规格](../specs/venus-start-prepare.md)。本文写怎么做、为什么这么做。网页分层、插槽、能力接口与资源分级沿用[剪辑中心 · Venus 改版的网页结构](videocut-center.md#venus-改版的网页结构)，这里只写开始页与准备页新增或改动的部分。

## 现状与前提

**代码现状**（`videocut-center`，2026-11-30，`53adbfb4`）：

- **网页**：骨架已有（[#695](https://github.com/zhongwater123/A-NAS/issues/695)）。
  - `screens/start/StartPage.tsx` 与 `screens/prepare/PreparePage.tsx` 只有布局和 `<Slot id="M…">` 占位。
  - `app/features.ts` 里的 `useLocalImport` 只记文件列表、建项目，不读文件（[MVVM 第 6 步](../specs/videocut-web-layers.md)拆掉了 `features.ts`，`useLocalImport` 现在在 `app/start/localImport.ts`）。`read` 固定为 `false`。
  - `useSelection`、`useSettings`、`useGenerate` 已接契约。
  - `useUpload` 只有“上传中断后继续”。
- **契约**：Venus 的接口都在 `api/paths/videocut.yaml`。下面这些已能覆盖开始页与准备页的大部分：
  - 建项目只收文件清单（`POST /projects`），读完一段报一段（`POST /projects/{id}/files`）；
  - 勾选与星标（`PATCH /selection`），设置（`PATCH /settings`）；
  - 报到（`POST /heartbeat`）；
  - 导入歌（`POST /song/import`）；
  - 开始生成（`POST /generate`，只在待生成时可调），交素材（`POST /assets`）。
- **服务端**：
  - 剪辑服务给这 29 个操作都挂了回答 501 的路由（`internal/videocut/protocol/handler.go`）。
  - 首版的配乐收存与 allin1 分析（`app/songs.go`、`app/jobmusic.go`）、项目授权与撤销（`app/projects.go`）可以沿用。
  - 首版的 `projects` 表按批次建模，不合 Venus 的状态机。
- **上传**：
  - 相册的网页上传是一个文件一个 multipart 请求，断了整段重传（`web/src/photos/api.ts` 的 `uploadPhoto`）。
  - 传输中心已经用 tus 断点续传：浏览器端 tus-js-client（`web/src/transfers/store.ts`），服务端 tusd（`internal/transfersapi/uploads.go`，[ADR 0019](../adr/0019-resume-uploads-over-tus-with-broker-held-files.md)）。

**已定前提**：

- 2026-11-30 用户与产品经理的决定见[决定记录](../decisions/2026-11-30-venus-start-prepare.md)：导入完才能生成、按小节切、五个风格按钮、成片长度固定、导入歌的限制、只做内置曲库，以及断点续传。
- 原片传进相册（[ADR 0038](../adr/0038-keep-montage-media-in-the-photo-library.md)），删作品不删原片（[ADR 0041](../adr/0041-edit-venus-films-on-one-timeline-per-project.md)）。

**约束**：

- 桌面的 CSP 原来是 `script-src 'self'`，不许编译 WebAssembly，mediainfo.js 在页面里跑不起来；2026-12-01 用户决定加 `'wasm-unsafe-eval'`（[局域网访问规格](../specs/lan-web-access.md)），随本功能一起合入。
- 实验 NAS 经局域网 HTTP 访问，不是安全上下文。WebCodecs 和 File System Access API 都用不了，所以首帧只能用 `<video>` 解码，刷新后也拿不回本机文件。
- 浏览器的 `<video>` 只能解码浏览器支持的编码。Windows 上的 HEVC 依赖系统扩展。
- 剪辑服务的请求体上限是 64 KiB；带文件清单的建项目与报读放宽到 256 KiB：200 段、文件名各 255 个汉字时约 200 KiB（[#771](https://github.com/zhongwater123/A-NAS/issues/771)）。

## 核心决策

### 1. 本机导入在浏览器里读，读完一段报一段

- **读元数据**：用成熟的库读文件头，不手写 MP4/MOV 解析器（[AGENTS.md 的“不重复造轮子”](../../AGENTS.md#不重复造轮子)）。
  - 要读的是时长、尺寸、旋转、拍摄时间和时区。
  - 比较了 mediainfo.js 和 mp4box.js，选定 mediainfo.js：mp4box.js 在大疆 MP4 上解析失败（[研究](../research/venus-local-import.md#读拍摄时间的库)）。它和 2.6 MB 的 wasm 在第一次导入时才加载。
  - 只有 UTC、没有时区的时间按浏览器所在时区分天；文件里没有日期的用文件修改时间（`lib/localRead.ts`）。
  - 浏览器一时读不了文件（`NotReadableError` 一类，如文件正被移动、被别的程序占用、在网盘或网络盘上）时，隔 0.5 秒、2 秒各重读一次，仍不行才算读取失败，原因记到控制台（[#952](https://github.com/zhongwater123/A-NAS/issues/952) P2-13）。mediainfo.js 的分析一次只跑一个（`queued`）：0.3.9 的 `analyzeData` 在已有分析进行中被拒时也会清掉 `isAnalyzing`，并发调用会让两次分析共用解析器、结果残缺，升级或改调用方式时要保留串行。
- **读首帧**：`<video preload="metadata" muted>` 跳到第 0.1 秒，画到 canvas，存成 JPEG 的 `Blob`。实测 106 段 4K HEVC 约 3 秒读完（[研究](../research/venus-local-import.md)）。
- **并行与存放**：
  - 同时读 4 段，读取队列用 `model/pool.ts` 的并发池（`model/localImport.ts`）；
  - 本机文件、读出的元数据和首帧 `Blob` 是桌面级资源，关剪辑窗口不丢；
  - 每个页面显示时，再由 `Blob` 生成自己的 objectURL。
- **报给服务端**：每读完一段（或读取失败），用 `POST /projects/{id}/files` 报上这段的元数据。服务端据此算“导入中 → 待生成”，网页不自己判状态。
  - 项目建立之前（开始页还没点“下一步”）只记在本机，点“下一步”时一次带上已读的部分。服务端应答文件 ID 后，网页通过 `PUT /projects/{id}/files/{fileId}/thumbnail` 存 JPEG 小图，“下一步”不等待小图上传，服务端先移除建项目期间点 × 去掉的文件；清空列表时删除这次创建的项目。后续读完、重选同一文件或在恢复上传时补选并成功读取的文件也会保存小图。首帧保存限并行 4 个，每段最多尝试 3 次。HTTP 400、404、413 立即结束，网络错误、超时、403、409、5xx 随下次报到（每 30 秒）重试。小图结束后解除它的离页提示，也停止仅为小图进行的报到。每段最多 128 KiB，空间检查在 SQLite 写事务前执行，数据卷到保留空间时返回 413，已保存的小图重复提交仍返回 204，原片导入不受影响。
  - 小图最长边 480 像素、大小不超过 128 KiB。只有作品所属成员可读写。小图存在 `venus_file_thumbnails`，在文件跳过、项目或账号删除时随对应文件清除。作品列表按拍摄时间选草稿封面，无法解析或缺少时间的段排最后，同一时间按清单顺序，读取失败及成片页添加的段不参与。用 `coverFileId` 指向选中段的小图，未保存时可用同一段已上传素材的首帧；两个服务端封面字段都缺时，使用同一段在本标签页提取的首帧。时间线已有第一镜时，只用 `coverAssetId` 和 `coverAt` 指向第一镜的起始画面，包括后来失败的项目。准备页根据 `hasThumbnail` 读取。读写小图不改变素材上传状态，也不占用上传原视频的名额。

### 2. 项目与状态在服务端按 Venus 重写

- **新表**：项目、文件清单两张，迁移带 `Down`（ADR 0034 决定 1）。首版的 `projects`、`batches` 表在 Venus 接好后再删，不在这个功能里删。
- **状态转换**：
  - 建项目、报读完的段时，服务端检查清单里是否每段都已读或读取失败；是就转为“待生成”。
  - 这样 PRD M3-1、M3-2、M4-5 里“没读完也能点”的路径不存在。
  - **添加素材**：待生成的项目加文件后状态不变，不退回导入中。清单里有没读完的段时，`POST /generate` 拒绝（`files_unread`）。这样状态机不加新转换，关掉标签页也不会删掉整理好的项目。
  - **读取失败的段**：报读失败时，服务端把它从勾选和星标里去掉；`PATCH /selection` 不接受勾选或星标读取失败的段。重试成功后由网页再勾回（`PATCH /selection`）。勾选为空时 `POST /generate` 按现有契约回答 `nothing_selected`。
- **名称**：
  - 服务端在每次勾选或报读之后，按勾选的段的拍摄日期重算，点“开始生成”时固定；
  - 同名时在后面加序号；
  - 规则写成一个纯函数，单独测试（`domain.VenusName`）。
- **表**：`videocut.db` 第 10 步加 `venus_projects`、`venus_files` 与 `venus_requests`（建项目与开始生成的请求键）。设置存成 JSON，开始生成后它就是快照。文件清单按名称、大小、修改时间唯一，修改时间按 UTC 存，拍摄时间原样存，保留时区。
- **报到清扫**：每 30 秒扫一次（[网页报到](../specs/venus.md#网页报到)）。
  - 只有读取队列里还有这个项目的段时，网页才为导入中或有段没读完的待生成项目报到；刷新后拿不到文件就不报到；
  - 建项目、`POST /files`、`POST /generate`、`POST /resume`、`POST /retry`、`POST /assets` 成功时服务端也记一次报到时间，免得刚进入要报到的状态、网页还没来得及第一次报到，就被清扫转走（`POST /retry` 之后作品回到排队中或生成中，上次报到还在失败之前）；
  - 导入中的项目 2 分钟没报到就删；
  - 有段没读完的待生成项目 2 分钟没报到，只从清单里去掉没读完的段；
  - 上传的当前轮次 75 秒没报到，名额过期。网页在报到里带上 tus 响应已确认的累计字节，作品正在等候的前序上传也算在内。连续 5 分钟没有收到更大的计数或新的成片素材时，作品显示为上传中断并释放名额。清扫和新名额申请在同一个写事务中回收过期和停滞的轮次。
  - 进展只存在剪辑服务内存里，无需增加数据库迁移。重启后给正在上传的作品一个完整观察期。旧版网页欠缺字节计数时，报到仍算活动。计数是标签页报告的观察值，适用于识别正常上传停滞。因停滞回收后，作品还有待传文件时，自动续传要等累计确认字节增加或新的素材成功交给作品。新素材入库后清掉停滞标记，成员也可以手动续传。勾选且未读失败的段都已交给作品时，自动续传直接进入排队中或生成中，无需占用上传名额。
- **配乐不可用**（2026-12-04 按 PRD v0.5 改）：导入歌时，设置里记下导入前选的内置歌（`settings_json` 的 `before`，不进契约；接连导入沿用最早那首，一首都没选过就记曲库第一首），随设置快照一起拍下。开始生成之后（上传中、上传中断、排队中、生成中、失败）导入的歌被判为不可用时，服务端把快照里的配乐换成记下的那首，带上 `song.replaced.title`（被换掉的导入歌名），项目状态和 `updatedAt` 不变，换下来的导入歌没有别处用就删掉。换的时机是分析结束的 `finish`（[`app/analysis.go`](../../internal/videocut/app/analysis.go)），每次报到清扫再兜底一次（服务在两步之间重启，或曲库后来才装上）。记下的那首不在曲库时用曲库第一首；没有曲库时保持不可用，留给编排。开始生成之后 `PATCH /settings`、`POST /song/import` 一律回 `project_state`。

### 3. 设置与曲库

- **内置曲库**：
  - 10 到 20 首。原曲有版权，仓库是公开的，所以歌不随软件包发布，而是装在剪辑服务存储目录下的 `catalog/`：`catalog.json` 加上各首的原曲（[安装手册](../runbooks/install-videocut-catalog.md)）。内测期间用 10 首测试歌（2026-12-02 用户决定）。
  - 离线用 allin1 分析出段落、拍点与强拍，写进 `catalog.json`；主歌加副歌的区间和 15 秒高潮起点由剪辑服务读入时算，与导入的歌用同一套规则（[`venussongs.go`](../../internal/videocut/domain/venussongs.go)）：
    - 区间从第一个副歌之前的第一个主歌开始，到紧接着的几个副歌结束，两端各取最近的强拍，所以切点都在小节线上；没有主歌就从第一个强拍开始；没有副歌取前 60 秒到最近的强拍；没有强拍就不可用。
    - 高潮起点是离第一个副歌最近的拍，往前挪到能留出 15 秒的拍；清单可以写人工核对过的起点，但必须在拍上。
  - 每首标情绪，以及是否固定显示：固定显示的正好三首，速度快、中、慢各一，排在最前。
  - 清单不合格（少于 1 首或多于 20 首、文件不在旁边、固定显示不是三首等）时不提供曲库，`GET /catalog` 回答 `catalog_unavailable`（503），新作品不带默认配乐；剪辑服务照常启动。
  - 开发模式下没有清单时，剪辑服务自己写一套“演示曲库”（程序生成的节拍声，[`democatalog.go`](../../internal/videocut/app/democatalog.go)），Fake 预览和测试都用它。
  - 试听沿用 `GET /songs/{id}/audio`，它已支持 Range，网页按 `highlightStart` 从高潮起点播。浏览器每次都重新验证（`no-cache` 加 ETag，没变时回答 304）：换曲库时可以保留 `id` 换文件，不能让浏览器播缓存里的旧文件。
  - 作品读出时按当前曲库核对内置歌：还在的，歌、高潮起点和成片长度都按当前曲库刷新（同一个 `id` 可能换了文件）；曲库里没有了（曲库换过）就标 `unusable`，成片长度清空，开始生成之前网页换成曲库的默认歌并提示，之后编排按生成失败 `service_down` 处理（建树 12-04 定，见[生成与编排技术设计 J4](venus-generate.md#j4-内置歌在开始生成后被移出曲库)）。曲库没装或不合格时不核对，免得一次装错就把所有作品的歌都标成不可用。
- **导入的歌**（[`app/venusimport.go`](../../internal/videocut/app/venusimport.go)）：`POST /song/import` 沿用首版的收存（按内容去重存进 `songs/`，FFmpeg 核对是音频、时长 30 秒到 8 分钟、不超过 100 MiB），再交给首版的 allin1 后台分析。
  - Venus 只用 allin1 的结构：找到能剪的主歌加副歌区间（同上面的规则）就是 `ready`，成片长度随之算出；没有强拍、解不出或分析多次失败是 `unusable`；之前是 `analysing`。首版成片要的计算 Worker 选段与 Venus 无关，不等它。
  - 作品读出时按歌的分析结果刷新状态，所以分析完成不用另外通知作品。`ready` 时按与曲库相同的规则算出 `highlightStart`，网页用 `GET /projects/{id}/song/audio` 试听。
  - 换歌或删作品后，没人用的歌照首版的规则清掉；首版判断“有没有人用”时也算上 Venus 作品设置里导入的歌。
  - `GET /projects/{id}/song/audio` 播作品当前的歌（内置的或导入的），带 Range，不缓存（同一个地址的歌会换）。ETag 带上歌的身份（曲库的 `id` 或导入歌的内容哈希）、大小和修改时间，换回一首更早存下的歌也不会被当成没变而回答 304。
- **成员音乐库**：`PUT /projects/{id}/song`（成员自己音乐库里的歌）初版不接，从契约里删掉，连同网页替身。
- **剪辑风格**：
  - 目录给四个预设（智能推荐、人物优先、风景优先、时间顺序）；
  - 设置加一个自定义文字字段，最多 100 字，因为它整段写进规划提示词；选哪个风格都生效；
  - 选“自定义”时风格 id 为 `custom`。
  - 2026-12-11 起网页不再给“自定义”和文字框（[决定](../decisions/2026-12-11-venus-acceptance-feedback.md)），契约不变；服务端照存文字，但 `VenusStylePrompt` 暂不把它写进提示词，“自定义”按智能推荐。
  - 风格怎么写进提示词见规格的[剪辑风格](../specs/venus-start-prepare.md#规则)，那句话由 [`domain.VenusStylePrompt`](../../internal/videocut/domain/venusstyle.go) 生成。
  - 规划沿用剪辑中心的任务：[`domain.VenusPlanning`](../../internal/videocut/domain/venusstyle.go) 把风格换成任务设置的 `ask`（自定义停用期间，默认指令后只接所选风格那句话，成员写的字照存且不交给规划模型）与 `chronological`（只有时间顺序为真，见[决定](../decisions/2026-12-03-venus-style-shot-order.md)）。Venus 建规划任务时取这两项，歌和其余设置由任务自己定；建任务的代码还没有写。两项经 `plan_brief` 请求到 Python 一侧，Go 与 Python 的测试读同一份[样例](../../internal/videocut/domain/testdata/venus-style-planning.json)。
- **比例**：设置加“自动还是手动”。自动时由服务端按勾选的段的横竖多数算，横竖各半取横屏；成员选过之后变手动，不再重算。

### 4. 开始生成后用 tus 把原片传进相册

- **相册加 tus 上传**：
  - 相册加一个 tus 上传端点，复用传输中心的 tusd 处理和浏览器端的上传队列（`transferStore`）；
  - 分片写进相册的暂存区，传完由相册按现有规则建视频资产（格式校验、去重、派生任务）；
  - 相册网页自己的上传也改走它，原有的 multipart 端点保留到相册网页切换完成。
- **拿到资产 id**：tus 上传结束时不返回业务数据，资产又要等相册校验、去重后才建好。所以相册加一个按上传 id 查结果的接口：网页在一段传完后轮询它，拿到资产 id；相册按内容去重命中时，返回已有资产的 id。
- **去重**：上传前，网页按名称、大小、修改时间向相册批量查已有的资产（一次最多 200 段），命中的不上传，直接交资产 id。
  - 相册的 `assets` 表现在只有文件名，原文件的修改时间要新加一列（迁移带 `Down`）；tus 上传时由网页随元数据带上。
  - 按这三项认文件是在省流量和误判之间取舍：两个不同文件三项都相同的概率很低，撞上时成片会用错画面（[规格](../specs/venus-start-prepare.md#边界与失败)）。
- **Venus 的上传**：
  - 整条上传由桌面级的“Venus 上传资源”负责（[`model/venusUpload.ts`](../../web/src/videocut/model/venusUpload.ts)，与 `model/localImport.ts` 并列），关剪辑窗口不停：`POST /generate` 成功后，它先去重，再按拍摄时间把勾选且没在相册里的段交给上传队列；每段传完，按上传 id 向相册查到资产 id，再调 `POST /projects/{id}/assets` 交给项目，服务端从这时开始分析这一段。
  - 相册那一侧（按文件特征查已有资产、上传并拿到资产 id）是资源里的一个接口 `Album`，由 #779 的相册接口实现；那边进 `videocut-center` 之前没有实现，开始生成后上传原地等待，测试用替身。
  - 剪辑窗口里的 `useUpload` 读取上传资源的进度和失败，也发起成员主动选择素材的续传。只把上传队列放到桌面级不够：查资产 id 和交给项目若留在窗口里，关窗后段照常传进相册，却没人交给作品。
  - 当前标签页收到自己发起的开始生成或续传结果后，才接手这次上传。首次发送 tus 请求、断网恢复或返回浏览器缓存页前，先用带轮次号的报到确认名额。第一次续传必须仍对应客户端指定的旧轮次。响应丢失时，用同一 `requestKey` 和相同输入查回该请求的结果。已提交的续传重放也不重新登记规划授权。浏览器缓存的相册上传地址先用 HEAD 查询偏移，地址确认失效后才新建上传。字节传完后也保留该地址，直到相册返回这次上传的处理结果。
  - 明确得知作品已删除（本页删除或作品接口返回 404）时，资源按作品取消还在上传队列里的段（`Album.cancel`）。对于另一标签页接手或作品已进入下一阶段，资源用 `Album.detach` 解除本页的传输关联，保留可能被另一页继续使用的上传地址。已经传完、相册正在建资产的段不撤回，留在相册里，与删除作品不删原片一致。
- **相册授权**（2026-12-02 用户定，#709 D10）：一个作品一条项目授权，以“成员 + 作品 ID”为幂等键，沿用首版的 `montage_grants`。
  - 第一段原片交给作品时（`POST /assets`），用这次请求带来的会话登记授权；之后每交一段就追加这一段。授权里只有真正交给作品的原片，没传完、没勾选的段都不在里面。
  - 授权不会过期，上传中断后不用续；会过期的是规划授权，由 `POST /resume` 重新登记。
  - 删除作品时撤销授权，相册暂时不可用就记进 `revocations` 重试；相册里的原片不动。
  - 授权 ID 记在 `venus_projects.grant_id`。启动对账时，Venus 作品和首版项目一样算“有主”，它的授权不会被当成没人要的撤掉。
- **排队**：勾选的段都交给作品后，整台 NAS 上另有作品在生成中（不论是谁的）就进排队中，否则进生成中：一台 NAS 一次只生成一个作品（2026-12-03 用户决定，#709 D13）。
  - **让位**：生成中的作品被删除（含删除账号）时，排队最久的作品（按点“开始生成”的先后）转为生成中（`StartQueuedVenus`，[`db/venus.go`](../../internal/videocut/db/venus.go)）；每次报到清扫也调一次，生成位因别的原因空出来也不会一直空着。生成完成、转失败时的让位等出片流程（M5）接上（2026-12-04 用户决定，#719 交叉评审）。
- **上传中的报到**：桌面级的 Venus 上传资源按[网页报到](../specs/venus.md#网页报到)调用 `POST /heartbeat`，覆盖去重查询、排队、tus、等待相册建资产和交资产。当前轮次由占用名额的事务分配，服务端同时按作品归属和轮次核对报到。浏览器 `pagehide` 用 `keepalive` 通知服务端并保留 tus 分片。
- **断网**：`transferStore` 遇到网络错误时挂起整个队列（`hold("offline")`）。Venus 的队列在确认当前作品仍持有或重新拿到名额后才放行。上传地址由 tus 客户端在浏览器保存，按登录者、作品、目标相册和文件特征匹配。
  - 准备页手动续传时用名称、大小、修改时间匹配原文件；可用与缺失的待传文件 ID、读完的新增文件和旧的 `uploadAttempt` 一起传给 `POST /resume`。服务端在同一个事务内验证仍是该次中断、应用清单并检查上传名额。若已有上传结果先到，则保留那一段。被跳过的段留在清单，记 `missingOnResume` 并取消勾选与星标，仍有已读的元数据。若无原素材可用或被名额挡住，清单不变。自动网络恢复与旧客户端的无请求体续传沿用清单。
  - 本标签页还有这个作品的上传任务、而且没有因需要成员处理的失败而停下时，上传中断不切页、不出横幅，由上传资源在网络恢复后调 `POST /resume` 接着传（`pageOf` 的 `uploadingHere`，[`lib/pages.ts`](../../web/src/videocut/lib/pages.ts)）；只有拿不到文件或任务已停下时才进准备页（2026-12-04 用户决定：代码按[规格](../specs/venus.md#作品状态机)改）。上传中断不弹横幅：准备页在导入进度行的位置显示“文件在本机，重新选择文件继续”和“选择文件”，本标签页还有部分文件时另有“继续上传”（[`ImportStatus.tsx`](../../web/src/videocut/screens/prepare/ImportStatus.tsx)）；成片页的“上传中断·重新选择文件继续”文案已备好，等生成中态（M5-1）放进去（2026-12-04 PRD v0.5 附录 A.2）。
  - 服务端在上传中断时仍收晚到的带 `fileId` 的 `POST /assets`，记下中断前已传完的段，项目状态等 `POST /resume` 再改。续传重新登记规划授权，有待传文件时再检查上传名额。登记失败或名额还被占用时，原标签页的上传资源稍后重试。
  - Venus 上传资源在网络恢复、看到项目是上传中断时，仍调 `POST /resume`，用于恢复后一时没有段传完的情况。这时不切页，也不出“重新选择文件”的提示。标签页关掉以后才需要重新选择文件。
- **上传卡住**：上传队列挂起（卷满、卷不可用、断网、会话过期）、成员在传输中心暂停，或相册与作品的请求一直出错重试时，网页继续尝试报到。即使报到成功，连续 5 分钟没有进展也会释放上传名额。作品窗口顶部的横幅说明原因（`useUploadStall`，[`app/shell/uploads.ts`](../../web/src/videocut/app/shell/uploads.ts)），恢复后横幅消失（2026-12-04 用户决定）。

## 接口变更

改完运行 `make api`，同步改 `web/src/videocut/mocks/`。

| 接口或类型 | 改动 | 原因 |
|---|---|---|
| `VideoCutLocalFile`、`VideoCutProjectFile` | 加 `readFailed`；读取失败的段 `read` 也为 `true` | 读取失败算读完，服务端要分得出来，失败的段不上传 |
| `VideoCutCatalog` | `songs` 去掉最多 3 首；每首加 `mood`、`highlightStart`、`pinned`；`styles` 改成四个预设 | 内置曲库 10 到 20 首，按情绪分组 |
| `VideoCutSettings`、`PATCH /settings` | 加 `aspectMode`（`auto`/`manual`）与 `styleText`（≤100 字） | 比例自动与手动；自定义风格 |
| `PUT /projects/{id}/song` | 删除 | 初版不接成员音乐库 |
| `VideoCutProjectSummary` | 写明按 `updatedAt` 排，它只随成员的操作变，服务端自己推进的进度不改它；加封面的来源（首帧或成片首帧的秒数） | PRD“按最近修改排”；生成后封面是成片首帧 |
| `POST /generate` | 清单里有没读完的段时回答 `files_unread`（409）；导入的歌开始生成后被判不可用时，服务端换成导入前那首（`song.replaced`） | 添加素材后，新段读完前不能生成；PRD v0.5 3.4 |
| `PATCH /selection` | 勾选或星标读取失败的段回答 `validation_failed`；报读失败时服务端自动去掉它的勾选和星标。星标的段总是勾选的，由服务端维持：星标时自动勾上，去掉勾选时去掉星标，同时要星标又不勾选回答 `validation_failed` | 读取失败的段自动取消勾选；星标的段一定进成片，不能是没勾选、不上传的段（2026-12-02 用户决定，网页和 AI 助手都按同一条规则） |
| `POST /heartbeat` | 改写说明：有段没读完的待生成项目也报到，超时只去掉这些段；导入时只在网页还拿着没读完的文件时报到；上传中的项目由桌面级上传资源报到，直到勾选的段都交给作品，上传进度不算报到；建项目、`POST /files`、`POST /generate`、`POST /resume`、`POST /retry`、`POST /assets` 也算一次报到（重置报到时间） | 添加素材时关掉标签页不删项目；关窗不判中断 |
| `POST /resume` | 原标签页网络恢复后也调它，不必重新选择文件 | 上传报到超时后重取名额 |
| `DELETE /files/{fileId}` | 去掉最后一段时删除作品，回答 204；清扫把待生成作品的段去光时也删除 | 没有素材的作品没有用处（2026-12-02 用户决定） |
| `POST /projects` | 成员已有 999 个作品（示例不算）时回答 `too_many_projects`（422），开始页提示先删一些 | 列表最多 1000 项，超出的作品看不到也删不掉（2026-12-02 用户决定） |
| `POST /assets` | 带 `fileId` 时，上传中断也可调：记下资产，项目状态不变，回到上传中只靠 `POST /resume`（它登记规划授权） | 网络恢复后上传队列自己接着传，某段可能在 resume 之前传完 |
| `VideoCutProjectSong` | 加 `replaced: { title }`：这首内置歌是开始生成后服务端换上来的，替下了导入的 `title` | PRD v0.5 3.4：生成中要说明换成了哪首 |
| `PATCH /settings`、`POST /song/import` | 开始生成后一律回 `project_state`（409） | PRD v0.5：生成开始后设置不可改，配乐也由服务端自动换 |
| `DELETE /projects/{id}`、`GET /projects` | 示例也能删：只记下调用者隐藏了示例（`venus_hidden_samples` 表），回答 204，重复删除也是 204；列表不再返回该成员隐藏的示例，按链接 `GET` 示例仍可读；删除接口去掉 403 `sample_read_only`；删除账号时清掉记录 | PRD v0.5：示例只读但可删，所有人共用一份，删除只对自己隐藏 |
| 相册 | 新增 tus 上传端点；按上传 id 查资产 id；按名称、大小、修改时间批量查已有资产（都在 `api/paths/photos.yaml`） | 断点续传；拿到资产 id；已传过的不重传 |

## 数据流

```
开始页拖入文件
  → 本机清单（桌面级）→ 读取队列，4 路：元数据库 + <video> 首帧
  → 点“下一步”：POST /projects（清单 + 已读部分）→ 项目“导入中”
  → 每读完一段：POST /files → 全部读完 → 服务端转“待生成”
准备页
  → 勾选、星标：PATCH /selection；设置：PATCH /settings；导入歌：POST /song/import
  → 点“开始生成”：POST /generate → “上传中”
  → 按名称、大小、修改时间问相册：已有的直接 POST /assets
  → 其余作为一个批次进上传队列（tus；传输中心只提示一次“已上传 N 个文件”）→ 相册暂存 → 建视频资产 → 按上传 id 查到资产 id → POST /assets → 服务端逐段分析
  → 勾选的段都交给作品 → 排队中或生成中（成片页接手）；上传中断时交齐的，等 resume 后直接排队或生成
```

## 失败路径

| 失败 | 谁发现 | 怎样处理 |
|---|---|---|
| 某段读不出元数据或首帧 | 浏览器 | 报 `readFailed`，服务端去掉它的勾选和星标，界面标“读取失败·重试”；重试成功再报一次并勾回（勾回的请求失败就在下次报到时连同结果再发；同一段的报读一个接一个发，旧的失败结果不会后到而盖掉重试的结果），仍失败提示“「文件名」无法读取，已取消勾选”；点“跳过”由网页调 `DELETE /files/{fileId}` 从清单删掉 |
| HEVC 解不出首帧（Windows 无扩展） | 浏览器 | 元数据能读就算读成功，首帧显示灰块，文件名在悬停提示里；悬停预览退回只显示首帧 |
| 超过 200 段、单段超 4 GiB、格式不支持 | 浏览器先拦，服务端再校验（`too_many_files`、`file_too_large`） | 提示原因，不进清单；超限和格式不支持的段不占 200 段的名额。加进已有作品时，名额按服务端最近一次给出的段数（含别的标签页加的）加上本标签页还没得到应答的段算；整批被拒的段从本机清单去掉 |
| 刷新或关掉标签页 | 服务端按报到判定 | 网页拿不到没读完的文件，不再报到：导入中作废；待生成只去掉没读完的新段；上传中转上传中断。重新选择文件时按清单对上，服务端已读的段只取首帧、信息用服务端的，服务端记为读取失败的段这次读成功就勾回（同重试）；没读完又对不上的段标“没找到文件”、可点跳过，不自动删（别的标签页可能正在读） |
| 点“下一步”后、作品建好前点了 × | 浏览器 | 这一段已作为未读发给服务端：作品建好后网页调 `DELETE /files/{fileId}` 删掉它，失败就在下次报到时再删；否则作品一直等它读完，2 分钟后作废。全部点掉时删掉刚建的作品，留在开始页 |
| 作品在别的标签页删了或已被作废 | 报到或报读取结果收到 `not_found` | 网页丢掉这个作品的段，不再报到、不再重发 |
| 报读或勾回时作品已开始生成 | 收到 `project_state` | 作品不再收清单的改动：这一段不再重发 |
| 上传断网 | `transferStore` | 挂起队列等网络，确认名额后从服务端记下的偏移接着传；过期先调 `POST /resume`；中断前传完的段照常交给作品 |
| 关掉剪辑窗口、上传在排队 | Venus 上传资源 | 照常交资产、替作品报到，不转上传中断 |
| 某段上传或交给作品失败 | Venus 上传资源 | 网络错误、服务端自身的失败（5xx、408、429）和登录过期（401：重新登录后传输队列接着传）5 秒后重试。重试也不会好的失败会停下这轮上传、通知服务端中断当前轮次。通知未送达时由 75 秒报到期限兜底。准备页显示“上传中断”和原因，点“继续上传”或选择文件后恢复。缺失的原段取消勾选前要先确认。重新取得名额后恢复相册上传，已经交给作品的段保留 |
| 同一段交了两次 | 服务端 | 同一个视频回答已交的那个，也算一次报到；换了视频回答 `conflict`（409），授权不追加，网页把这段当作已交、接着传别的 |
| 相册登记了授权、随后说这段不可用 | 服务端 | 回答 `assets_unavailable`（422），把这段从授权里撤出；授权从第一次登记起就记在作品上，删除作品时照样撤销 |
| 导入的歌超限或没有拍点（开始生成之前） | 服务端（413、422、`unusable`） | 提示原因，配乐回到上一首 |
| 导入的歌开始生成之后才分析为不可用 | 服务端 | 自动换成导入前选的那首，项目状态不变，不转失败，上传照常；生成中显示“导入的歌识别不到节拍，已改用「歌名」”（PRD v0.5） |
| 两个作品同时开始上传（也包括续传） | 服务端 | 同一写事务检查整台 NAS 的上传名额并保存状态。另一个作品返回 `upload_busy`（409），直到占用者传完、确认中断或被删；已收齐素材的作品直接生成或入队 |

## 代码架构

| 层 | 新增或改动 |
|---|---|
| `web/src/videocut/lib/` | 读元数据与首帧的封装（调用选定的库）、名称规则的显示格式、按天分组 |
| `web/src/videocut/app/` | 补全 `useLocalImport`（读取队列、报读、只在队列里有未读的段时报到、刷新后对清单，对不上的未读段标“没找到文件”）、Venus 上传资源（桌面级：去重、交给上传队列、按上传 id 查资产 id、交资产 id、替作品报到、断网恢复后调 `resume`）与只读它状态的 `useUpload`；`useSettings` 加比例模式与自定义文字 |
| `web/src/videocut/screens/start/` | M2-1 导入面板、M2-2 下一步、M1-1 作品卡片、M1-2 删除、M1-3 反馈，各替换自己的插槽 |
| `web/src/videocut/screens/prepare/` | M3-1 至 M3-4、M4-1 至 M4-5 |
| `web/src/feedback/` | 给“问题反馈”面板加一个从外部打开的入口（公共代码，按[分支规则](../development/videocut-center-branch.md)分类） |
| `web/src/photos/`、`internal/photos/` | tus 上传端点、按上传 id 查资产、按文件特征查资产、`assets` 加原文件修改时间，以及网页切换（公共代码） |
| `internal/videocut/` | 新的项目与文件表、状态转换、名称规则、报到清扫、曲库目录；删掉对应的 501 路由 |
| `api/` | 见[接口变更](#接口变更) |

## 考虑过的替代方案

- **导入没读完也能生成**：服务端只传读完的段，没读完的跳过并提示。
  - 好处是成员不用等。
  - 落选：本机导入实测只要几秒，等待的代价很小；而没读完的段会被悄悄丢掉，还要改状态机和契约。产品经理与用户选了按状态机做（[决定](../decisions/2026-11-30-venus-start-prepare.md)）。
- **断点续传先传进用户空间，再用相册的“从 NAS 文件夹导入”复制进图库**：不用改相册。
  - 落选：20 GB 素材要多写一遍磁盘，还要清理中转文件。
- **用 WebCodecs 解首帧**：更快，还能在 Worker 里解。
  - 落选：局域网 HTTP 不是安全上下文，浏览器不提供。
- **手写 MP4/MOV 文件头解析**：不加依赖。
  - 落选：违反“不重复造轮子”；手写的二进制解析器还要配 fuzz 测试。
- **读元数据用哪个库**：mediainfo.js 与 mp4box.js 还没有实际比较，实施子票里先比较再选，结果写进研究文档。
- **导入的歌不限长度、只分析前 8 分钟**：符合 PRD“不限大小时长”。
  - 落选：成片只用主歌加副歌，长歌没有好处；截取要多做开发，结果也可能截掉副歌。

## 实施顺序

方案过审后，在功能 issue 下拆子票。建议顺序：

1. **契约**：按[接口变更](#接口变更)改契约与替身。后面各项都依赖它。
2. **本机导入**：读元数据库的比较与选定、读取队列、报读。
3. **项目与状态**：服务端的新表、状态转换、名称规则、报到清扫。
4. **开始页**：M2-1、M2-2、M1-1、M1-2、M1-3（含反馈面板的外部入口）。
5. **准备页的素材整理**：M3-1 至 M3-4。
6. **曲库与生成设置**：M4-1 至 M4-4，包括内置曲库的离线分析，以及三个风格预设写进提示词的那句话。
7. **相册的 tus 上传与开始生成**：相册端点（上传、按上传 id 查资产、按文件特征查资产）、网页切换、M4-5。

第 2、3 项可以并行；第 7 项只依赖第 1 项，可以提前开始。

公共代码按[分支规则](../development/videocut-center-branch.md#公共代码的改动怎么提)走主干 PR，不加在本 PR 上：

- 相册的 tus 上传端点、按上传 id 查资产、按文件特征查资产、`assets` 加原文件修改时间与相册网页切换（第 7 项的相册部分），从 `main` 拉分支、PR 目标选 `main`，相册的文档（[相册规格](../specs/photo-library.md)等）随它一起改；
- “问题反馈”面板的外部入口（第 4 项里 `web/src/feedback/` 的改动）同样单独提主干 PR。

主干 PR 还在等审核、剪辑中心又急着用时，按分支规则用指向同一提交的副本分支先合进 `videocut-center`。

## 风险

- **元数据库读不准拍摄时区**：分天就和手机相册不一致。缓解：先在三套评测素材上比较，读不出时区的用文件修改时间，并在研究文档记下哪些机型有问题。
- **Windows 的 HEVC**：首帧和悬停预览可能都没有，准备页只剩灰块。缓解：元数据照读，至少能分天和勾选；内测前在 Windows 上实测，必要时提示测试者安装 HEVC 扩展。
- **关窗后上传出错没地方提示**：Venus 上传资源在剪辑窗口关着时也在跑，交资产失败（例如相册里那段已被删除）时没有窗口可以弹提示。缓解：失败写在项目状态上，开始页卡片显示；实施时专门测“关窗以后段才传完”。
- **改相册上传影响相册本身**：缓解：新旧端点并存，相册网页切换单独验证；相册原有的上传测试全部保留。
- **风格预设的效果说不清**：预设只是提示词里的一句话，没有可量化的标准，验收只能靠素材主人判断。缓解：在三套评测素材上每个预设各生成一次，效果差就退回只留智能推荐（规格的[边界与失败](../specs/venus-start-prepare.md#边界与失败)）。
- **曲库的离线分析**：10 到 20 首都要人工核对高潮起点。缓解：先上 3 首固定的，其余陆续加。

## 关联

- 规格：[Venus 开始页与准备页](../specs/venus-start-prepare.md)、[Venus](../specs/venus.md)
- 决定：[2026-11-30](../decisions/2026-11-30-venus-start-prepare.md)
- 研究：[本机导入要多久](../research/venus-local-import.md)
- 技术设计：[剪辑中心](videocut-center.md#venus-改版的网页结构)、[配乐](videocut-music.md)
- ADR：[0019](../adr/0019-resume-uploads-over-tus-with-broker-held-files.md)、[0038](../adr/0038-keep-montage-media-in-the-photo-library.md)、[0041](../adr/0041-edit-venus-films-on-one-timeline-per-project.md)
- 代码：[`web/src/videocut/app/start/`](../../web/src/videocut/app/start/)、[`web/src/videocut/app/prepare/`](../../web/src/videocut/app/prepare/)、[`web/src/videocut/model/localImport.ts`](../../web/src/videocut/model/localImport.ts)、[`web/src/videocut/lib/localRead.ts`](../../web/src/videocut/lib/localRead.ts)、[`internal/videocut/app/venus.go`](../../internal/videocut/app/venus.go)、[`web/src/photos/api.ts`](../../web/src/photos/api.ts)、[`web/src/transfers/store.ts`](../../web/src/transfers/store.ts)、[`internal/transfersapi/uploads.go`](../../internal/transfersapi/uploads.go)、[`internal/videocut/protocol/handler.go`](../../internal/videocut/protocol/handler.go)
- Issue：[#709](https://github.com/zhongwater123/A-NAS/issues/709)、[#952](https://github.com/zhongwater123/A-NAS/issues/952)

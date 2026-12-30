# Venus 预览代理片的技术设计

状态：draft
更新时间：2026-12-07

行为与验收见[规格](../specs/venus-preview-proxy.md)。本文写第 10a 步怎么做：现状、几个做法、数据怎么流、失败怎么走、代码放在哪、按什么顺序做。为什么要预转、代理片参数为什么这样定，见[成片页技术设计 · 决策 1](venus-cut.md#1-预览在网页里接着放代理片以配乐为时钟)，这里不重复。

## 现状与前提

基线：`origin/videocut-center` 的 `a50d8c0f`（2026-12-07）。

- **读的一侧已有**（第 10 步，#885）：`getVideoCutProxy` 经 [`venusmedia.go`](../../internal/videocut/app/venusmedia.go) 的 `Proxies` 接口打开代理片，支持 Range（不写结尾的 Range 每次最多回 2 MiB，不让长视频一直占着浏览器的连接，见[调查](../investigations/2026-12-08-videocut-preview-seeks.md)）；`Options.Proxies` 为空时每段都回 `ErrProxyNotReady`。错误定义在 [`domain/venusproxy.go`](../../internal/videocut/domain/venusproxy.go)。契约里素材的 `proxy` 是可选的，网页没拿到时当作已转好（[决定](../decisions/2026-12-02-venus-cut-page.md#预览的代理片12-04)）。
- **网页只拉一次**：播放器 [`model/player.ts`](../../web/src/videocut/model/player.ts) 的 `load` 给每个镜头设一次地址；拿到 409 后不会再拉，10 秒后报“这段画面加载失败”，只有成员点“重试”才重拉。所以代理片晚一点转好，网页也看不到，要补网页一侧（决策 7）。
- **视频交来的时点**：上传的视频经 `AddVenusAsset`，成片页新加的经 `addCutVenusAsset`（[`venusassets.go`](../../internal/videocut/app/venusassets.go)），这时 `venus_files` 记下 `asset_id` 与 `object_id`（#852 J1）。读原片照 `frameOf` 的做法：用项目授权 `grants.Open(grantID, assetID)` 打开，核对 `object_id`（这行 `object_id` 为空时不比）。
- **同一个资产可能交来两次**：网页上传带 `reuse`（[`model/album.ts`](../../web/src/videocut/model/album.ts)），相册遇到内容相同的文件返回已有的资产（[`photos/uploads.go`](../../internal/photos/uploads.go) 的 `Reuse`）。所以同一项目里两个内容相同的本机文件会拿到同一个 `asset_id`；`AddVenusAsset` 不查重，只有 `addCutVenusAsset` 用 `holds` 查。
- **`venus_files` 是整行保存的**：[`db/venus.go`](../../internal/videocut/db/venus.go) 从内存里的项目整行 upsert，列表里没有的行先删再插。挂在这张表上的列，任何“先读后存”的路径都可能把它写回旧值。
- **相册资产内容不可变**（[ADR 0006](../adr/0006-use-a-managed-photo-library.md)）：同一个 `asset_id` 的内容不会变，`object_id` 核对只是多一层保险。进回收站是暂时状态：在回收站时授权打不开，`lookup` 回 `GrantTrashed`，恢复后又能打开（`internal/photos/grants_test.go`）。
- **导出的写法可以照搬**：导出有自己的协程 `RunVenusExports`（[`venusexport.go`](../../internal/videocut/app/venusexport.go)），按库里的顺序一次做一个，有唤醒通道；服务启动时 `restartVenusExports` 把渲染到一半的放回去、删掉中间文件；`removeOrphanFilms` 删掉没有项目的成片。
- **持久任务不合用**：剪辑中心的调度协程同一时刻只执行一个任务的一个步骤（[剪辑中心技术设计 · 持久任务](videocut-center.md#持久任务)），转码放进去会挡住生成。
- **FFmpeg Worker 只收只读描述符**：架构总览不变量 16 与 [ADR 0017](../adr/0017-run-the-media-center-through-the-file-broker.md) 规定 FFmpeg 只在看不到数据卷的 Worker 里运行、只接收只读描述符；`ffmpegworker` 发送前用 `ReadOnly` 拦下可写的描述符（[`client.go`](../../internal/ffmpegworker/client.go)，`TestWritableInputsAreRefusedBeforeDialing`）。Worker 以 `DynamicUser=true` 运行（`deploy/systemd/system/anas-ffmpeg@.service`），也打不开剪辑中心的文件。
- **现成的分段 MP4 输出**：`stream` 操作把视频转成分段 MP4（`frag_keyframe+empty_moov+default_base_moof`，至少每秒一个分段）从管道写回，见 [`command.go`](../../internal/ffmpegworker/command.go)。编辑操作用 `Background` 优先级、4 个线程（`editThreads`）、nice 10（[`edit.go`](../../internal/ffmpegworker/edit.go)）。全机后台请求共 2 个槽位（[`admission.go`](../../internal/ffmpegworker/admission.go)），凡是编辑类操作都按后台排：Venus 的导出、首版剪辑中心的任务（`RunJobs` 与 [`render.go`](../../internal/videocut/app/render.go) 的取帧、分段、拼接）、相册的剪辑分析都在里面，谁先到谁用。
- **结束时说明成败的现成写法**：`stream` 先回成功再写数据，FFmpeg 中途退出时连接只是正常结束（[`server.go`](../../internal/ffmpegworker/server.go) 的 `serveStream` 只在 Worker 一侧拿到退出码），收的一方分不出完整还是被截断；`segment`、`assemble` 靠先写完再回 `Size`。`frames` 操作是边做边发、最后再发一条结果：每帧一条消息，然后一条空消息，再一条结果（[`edit.go`](../../internal/ffmpegworker/edit.go) 的 `serveFrames`、`writeFramesTrailer`），中途失败时结果说失败，收的一方丢掉已收的。
- **数据目录在数据卷**：`ANAS_VIDEOCUT_ROOT=/srv/a-nas/data/videocut`，不占系统盘；数据卷离线时整个服务回 503。
- **现在交来的视频移不出项目**：`RemoveVenusFile` 只在上传前（`importing`、`pending`）可用，那时还没有代理片；上传后只能删整个项目。
- **单段时长不限**：Venus 只限单段 4 GiB（[开始页与准备页规格](../specs/venus-start-prepare.md)）。
- **已定的前提**（[决定](../decisions/2026-12-02-venus-cut-page.md#代理片转码92812-07)，12-07）：只用 CPU；转码和相册的分析同时跑；成片页插队；30 分钟指标不包括代理片；硬件转码等部署到实验 NAS 后再做。

## 核心决策

### 1. 单独一个代理片队列，照导出的写法

新加协程 `RunVenusProxies`：一次转一段，转完取下一段，没有活时睡到被唤醒或 1 分钟后再看。视频交来、成片页来要、导出结束时唤醒它。

- 不走持久任务：那个调度协程一次只跑一步，转码会挡住生成；任务的“需要处理”“取消”这些语义代理片也用不上。
- 一次只转一段，整个剪辑服务全局一路，不是每个项目一路：转码和导出共用一个进程内名额，见决策 3。FFmpeg Worker 自己不限代理片的并发（12-07 [决定](../decisions/2026-12-02-venus-cut-page.md#代理片转码92812-07)），靠这里保证转长片时全机 2 个后台名额至少留 1 个给别的剪辑操作。

### 2. 状态单独一张表，按“项目 + 素材”记

新表 `venus_proxies`，主键 `(project_id, asset_id)`，随项目删：

| 列 | 含义 |
|---|---|
| `object_id` | 交来时的内容身份，可以为空（#852 J1 之前交来的） |
| `state` | `pending`、`ready`、`failed` |
| `reason` | 失败原因：`unreadable`、`source_gone`、`worker_failed` |
| `tries` | `worker_failed` 已经试了几次 |
| `due_at` | 重试、等回收站、磁盘满时，最早什么时候再试 |
| `wanted_at` | 成片页最近来要这个项目的时间，项目一层的插队（决策 4） |
| `asked_at` | 成片页最近单独来要这一段的时间，镜头一层的插队（决策 4） |
| `yielded_at` | 最近一次让给导出的时间（决策 3） |

- **为什么不挂在 `venus_files` 上**：那张表整行保存，挂在上面的列会被别的路径写回旧值；而且同一个资产可能在两个文件行上出现，按文件记会转两次、写同一个文件。按“项目 + 素材”记，一个资产只转一次。
- 视频交来时，在记 `asset_id` 的同一个事务里 `INSERT … ON CONFLICT DO NOTHING` 一行 `pending`；同一个资产再交来不新增。
- 这张表只由几条专门的语句写：交来、插队、让路、队列推进、删除。不进项目的整行保存。
- 迁移时，给已有 `asset_id` 的视频补一行 `pending`，就是规格里的“升级前已有的补排进队”。
- 示例作品不在表里，不会被排队。
- 素材列表（`listVideoCutProjectAssets`）按 `(项目, asset_id)` 连这张表给出 `proxy`，`proxy` 在契约里改回必填。

**取下一段**：`state = 'pending'`、`due_at` 已到、项目还有授权的行里，按这个先后：

1. `yielded_at` 不为空的（让给导出、被打断的那段）；
2. `wanted_at` 不为空的，新的先；同一个项目里再按 `asked_at`，不为空的、新的先（决策 4 说怎样让正在看的镜头排在预取的前面）；
3. 其余按交来的先后。

转好或失败时，`due_at`、`wanted_at`、`asked_at`、`yielded_at` 一起清掉。

### 3. 和导出共用一个后台名额，导出来了转码停下

进程内加一个只有一个位置的“后台名额”，导出和转码都要先拿到它：

- 转码只在没有导出占着、也没有导出在等时拿。
- 导出拿名额时，如果转码占着，就取消转码那段的上下文，等它放手。被取消的那段删掉临时文件，仍是 `pending`，记 `yielded_at`，不计重试次数，下一轮最先转它；开始转时清掉 `yielded_at`。
- 导出结束放手后唤醒转码协程。

这样 Venus 的导出和转码同一时刻只发 1 个后台 FFmpeg 请求。首版剪辑中心的任务（`RunJobs` 里的生成、改后重出、一句话重剪）会在 `render.go` 取帧、渲染，也排后台名额，但不拿这个进程内名额。它们已经没有入口：剪辑中心注册的接口（[`protocol/handler.go`](../../internal/videocut/protocol/handler.go)）全是 Venus 的，网页也只剩 Venus 的页面；Venus 自己的任务在 `RunJobs` 里只分析、规划、排镜头，不调 FFmpeg。只有升级前没跑完的首版任务会在服务启动后接着跑完，这时剪辑中心可能短暂占满全机 2 个后台名额。这是一次性的，不为它改首版代码。

### 4. 成片页插队

`VenusProxy` 回 `ErrProxyNotReady` 时：

- 项目一层：这个项目所有 `pending` 的行，`wanted_at` 设成现在。同一个项目 10 秒内只写一次。
- 镜头一层：被要的那一行，`asked_at` 设成现在，在本项目里排最前。同一行 10 秒内只写一次。网页预取的下一个镜头不走这一层，只随项目一起排（见本节末）。
- 然后唤醒转码协程。正在转的那段不停，转完就轮到插队的。
- 几个项目先后来要时，后来要的排在前面，就是“后来的成员在看，先顾他”。

两层记在两列，节流也分开算，所以成员 10 秒内换看另一个镜头，那个镜头照样排到第一；项目一层后来再被要（比如预取），也只刷新 `wanted_at`，抹不掉正在看的那段在 `asked_at` 上的领先。第一稿两层共用 `wanted_at`、被要的那段多加 1 毫秒，项目一层刷新时会把它和其余拉平，由交来的先后决定谁先，预取的可能排到正在看的前面（#942 评审）。

**正在看的镜头先于预取的**：播放器给当前镜头设好地址后，紧接着给下一个镜头设地址预取（`model/player.ts` 的 `load`）。两个都是 `pending` 时，若都按“新的先”，后到的预取请求会排到正在看的前面。所以预取的地址带 `prefetch=1`（`getVideoCutProxy` 加这个可选查询参数），服务端对它只做项目一层的插队，不做镜头一层。网页只在素材列表还说下一个镜头是 `pending` 时才带 `prefetch=1`；已知转好的，预取和正在看用同一个地址，浏览器只存一份（#939 评审）。

**`pending` 的镜头网页照样要设地址**：插队靠这次请求触发。决策 7 只是不让它走 10 秒报失败，地址照设，拿到 409 也不重拉；转好后由轮询换上。

### 5. FFmpeg Worker 的 `proxy` 操作与文件格式

`internal/ffmpegworker` 是公共代码，从 `main` 拉分支提主干 PR（[剪辑中心分支规则](../development/videocut-center-branch.md)）。

| 项 | 做法 |
|---|---|
| 输入 | 1 个只读描述符：原片。不传可写的描述符，守住不变量 16 |
| 参数 | 没有可调的。请求按 `DisallowUnknownFields` 解码，规格全由 Worker 定 |
| 命令 | 编码照 [#841 的复现命令](../research/venus-cut-preview-proxy.md#复现)：libx264 veryfast、crf 23、`-maxrate 4M -bufsize 8M`、`yuv420p`、`-an -sn -dn`。关键帧不用 #841 的 `-g 30`，改用 `-force_key_frames expr:gte(t,n_forced)` 按时间每秒一个：`-g` 数的是帧，24、25 fps 时间隔 1.2 秒以上，5 fps 或可变帧率的录屏会有好几秒，拖动时跳得慢（#943 评审）。缩放改成封顶：短边不足 720 不放大（`min(720, 短边)`），#841 的命令会放大。按拍摄方向转正；线程照 `editThreads`，nice 10，`Background` 优先级 |
| 输出 | 照 `stream` 出分段 MP4：`-movflags frag_keyframe+empty_moov+default_base_moof`，关键帧每秒一个，所以每秒一个分段。FFmpeg 写进管道、不打开任何输出文件，Worker 照 `frames` 的写法发回：先回一条带原片时长的成功，再把数据分成多条消息发，然后一条空消息，最后一条结果，写明 FFmpeg 是否正常退出、一共发了多少字节。分段 MP4 不是最终的代理片，剪辑中心收完再整理（见下） |
| 原片时长 | Worker 先用 ffprobe 读原片时长，放进第一条回应。读不出时长、没有视频流回 `unreadable`；ffprobe 被信号杀掉（如内存不足）回 `failed`，按 Worker 出故障重试，不记 `unreadable`（#943 评审）。剪辑中心用它算输出上限，不用 `venus_files.duration`：那是浏览器报的，可能为空或不准。时长来自成员的文件，坏的或造出来的文件能报出任何数，所以剪辑中心把不是数、不大于 0 或超过一天的时长记 `unreadable`，免得上限永远放不下（每 10 分钟空等一次）或算溢出变成没有上限（#942 评审） |
| 时限 | Worker 用自己读到的时长定：60 秒加时长的 4 倍，到时停下 FFmpeg、结果回 `failed`。FFmpeg 被信号杀掉也回 `failed`。4 倍是给 4 线程、和分析同时跑留的余量，部署到实验 NAS 量过速度后再收紧。本身不设固定封顶，但 Worker 实例有 `RuntimeMaxSec=8h`（`anas-ffmpeg@.service`），所以一段最多转 8 小时；按 4 倍算，原片超过约 2 小时就可能先碰到这条，被 systemd 停掉后按 Worker 出故障重试，第 3 次失败记 `worker_failed` |
| 编码方式 | 只在一个函数里选，现在只有 libx264。以后加核显转码只改这里，剪辑中心不用动 |

剪辑中心收到后边收边写进自己目录里的临时文件（决策 6），所以磁盘满时它自己就能看到 `ENOSPC`。

**怎样算收完整**：只有收到最后那条结果、结果说成功、并且字节数和收到的一样，才往下整理。连接在结果之前断了（Worker 被停、崩溃、FFmpeg 中途出错），或结果说失败，都删掉临时文件，按“Worker 出故障”重试。这样转到一半被停的半截文件不会被标成 `ready`。

**收完后整理成普通 MP4**（12-07 [决定](../decisions/2026-12-02-venus-cut-page.md#代理片转码92812-07)）：代理片要整段转完、标成 `ready` 后才给网页，用不着“边传边能播”的分段格式。所以剪辑中心收完整段分段 MP4 后，改写成索引（`moov`）在文件开头的普通 MP4，和 #841 实测的 `+faststart` 文件是同一种：浏览器读到开头就知道每一秒在哪，从中间开播一步跳到。

- 只是重新封装：画面数据原样搬，不解码、不重新编码，所以不违反“FFmpeg 只在 Worker 里跑”。
- 用成熟的 Go MP4 库做（候选 Eyevinn 的 `mp4ff`、abema 的 `go-mp4`），不手写解析器（AGENTS.md“不重复造轮子”）。第 1 项先确认选哪个、它能不能直接做这件事。
- Worker 的输出来自用户上传的原片，要当不可信的输入解析：整理前先过输出上限；解析或整理失败按 `unreadable` 记；整理函数加 fuzz 测试。
- 整理时多一份临时文件，磁盘上同时有两份，整理完删掉分段那份。

**输出上限**由剪辑中心边写边数，超过就停下、按 `unreadable` 记；Worker 按同一个公式也数一遍，下一块会超过时停下 FFmpeg、结果回 `too_large`。公式是：上限是（Worker 报来的原片时长 × 4 Mbit/s + 8 Mbit）× 1.5 + 1 MiB。照 `assemble` 的推法（[剪辑中心技术设计](videocut-center.md#ffmpeg-worker-的新操作)）：码率上限 4 Mbit/s 乘时长；VBV 缓冲开头约九成满，最多再多出一个 `bufsize` 8 Mbit；1.5 倍留给分段的 `moof` 与估算误差；1 MiB 给 `moov` 这些索引。不加 8 Mbit 时，3 秒左右、画面复杂的 1080p 短片就会被误判超限。


### 6. 存放：每个项目一个目录，先写临时文件

- 正式文件：`videocut/proxies/<项目 ID>/<素材 ID>.mp4`；临时文件都在 `videocut/proxies/<项目 ID>/.incoming/` 下：收到的分段 MP4 是 `<素材 ID>.frag.mp4`，整理出的普通 MP4 是 `<素材 ID>.mp4`，都由剪辑中心以 `O_EXCL`、0600 创建。
- 收完：整理成普通 MP4，删掉分段那份；整理出的文件 `fsync`，改名成正式文件，再 `fsync` 目录，最后在库里设 `ready`。设 `ready` 的事务里再查一次这行还在，不在了就删掉文件。
- `Open` 只在库里是 `ready` 时开正式文件，并核对传进来的 `objectID` 与这行的 `object_id` 相同；任何一边为空时不核对（见 `Proxies` 的注释）。

### 7. 网页：等待中的镜头转好后自动重载

- 素材列表里 `proxy = pending` 的镜头显示灰块“加载中”，不走 10 秒报失败；地址照设，好让服务端插队（决策 4）。这是 12-04 决定里“网页据此把还没转好的镜头显示成灰块”的本意；10 秒报失败只用于 `ready` 却拉不到的镜头。
- 当前镜头或下一个镜头是 `pending` 时，网页每 5 秒重拉一次素材列表；变成 `ready` 就重载这个镜头的地址。没有 `pending` 的镜头时不轮询。轮询用页面已有的 `useInterval()`，和别的轮询一样，窗口最小化时停、恢复后接着查（#939 评审）。
- 只重载还没出过画面或已经失败的镜头。素材列表有缓存、只在等待时才轮询，它说的 `pending` 可能早已过时：服务端早已转好、画面已经出来的镜头，列表后来才说 `ready`，不丢掉已缓冲的画面重拉（#939 评审）。预取的镜头转到前台时同样处理。
- 素材列表说 `failed` 时，镜头立刻显示“这段画面加载失败”，不再等 10 秒：网页已经知道拉不到了。已导入素材里照[决定记录](../decisions/2026-12-02-venus-cut-page.md)第 46 条置灰、标“无法预览”。
- 代码在 `model/player.ts`（当时在 `app/player.ts`）与素材列表的查询（`useImported`），是网页一侧的改动，单列为实施顺序的第 5 项，在本 PR 里做（12-07 [决定](../decisions/2026-12-02-venus-cut-page.md#代理片转码92812-07)）。成片页规格 M6-1 的“10 秒报失败”跟着加了这个例外。

### 8. 缩略图优先从代理片取，取过的存起来（12-08 演示后加）

封面、镜头卡和候选的缩略图（`getVideoCutFrame`）原来每次都从相册原片现解一帧、不保存。演示机实测大疆 4K HEVC 原片每帧约 1.9 秒，1080p 约 0.25 秒，720p 代理片约 0.2 秒；同事换台电脑登录时，浏览器缓存为空，每张封面都要重解，且同时最多解 4 张。现在代理片做好后从代理片取，取不到（还没做好、失败或超出代理片时长）退回原片；取到的 JPEG 存在 `proxies/<项目>/frames/<素材>@<毫秒>.jpg`，先写临时文件再改名，随项目删除。代理片是 720p，缩略图长边 320，画质看不出差别。存下的帧不再回头核对相册：原片移进回收站后，项目里已存的帧仍能看到，直到项目删除。每个项目的帧最多 64 MiB（约 3000 张），超出时按最近使用淘汰到四分之三；取帧前先拿到同时取帧的名额（4 个）再打开代理片或原片；取帧期间项目被删除的，写完发现项目已不在就把目录一并删掉，请求中途取消也照样检查（#963 评审）。数据卷到了保留空间就只返回帧、不写缓存；服务启动时清掉写到一半的 `.part` 帧。

## 数据流

```text
网页上传完一段 ──AddVenusAsset──▶ venus_files: asset_id, object_id
                                 venus_proxies: (项目, 素材) pending
                                          │ 唤醒
                                          ▼
                RunVenusProxies：取下一段（让路的、插队的先）
                                          │ 拿后台名额（导出来了就让）
                                          ▼
     grants.Open(授权, 素材) ──只读描述符──▶ FFmpeg Worker `proxy`
                                          │ 分段 MP4，经连接写回
                                          ▼
       剪辑中心边收边写 .incoming/<素材>.frag.mp4（边写边数上限）
                                          ▼
      收完：用 Go MP4 库整理成索引在开头的普通 MP4（只搬数据，不重编码）
                                          ▼
             fsync、改名 → 库里设 ready（或 failed + 原因）
                                          ▼
成片页 ──getVideoCutProxy──▶ VenusProxy ──Proxies.Open──▶ 正式文件（Range）
        还没好：409 proxy_not_ready，并把这一段和这个项目插到队首
        网页：镜头是 pending 时每 5 秒查素材列表，ready 就重载
```

## 失败路径

| 情况 | 怎么判断 | 结果 |
|---|---|---|
| 原片读不了 | Worker 回 `unreadable`（包括读不出时长），转出来是空的（0 字节、没有视频帧），或收到的分段 MP4 整理不了 | `failed(unreadable)`，不重试 |
| 输出超限 | 剪辑中心边写边数，超过决策 5 的上限 | 停下、删临时文件，`failed(unreadable)` |
| 原片在回收站 | `grants.Open` 回资产不在，再用授权的 `lookup`（`assetStates`）查到它在回收站 | 仍 `pending`，`due_at` 设成 10 分钟后，不计次数。恢复后接着转 |
| 原片不在了 | `grants.Open` 回资产不在，`lookup` 也查不到它（已彻底删除或看不到了）；或打开的 `object_id` 和这行不同（这行 `object_id` 为空时不比） | `failed(source_gone)` |
| 授权被撤销 | `grants.Open` 回授权错误。只有删项目时才会撤销 | 不记失败：这行通常随项目一起删了；万一项目还在（比如恢复的目录里少了授权），仍 `pending`，10 分钟后再看，不计次数 |
| Worker 出故障 | Worker 接下这段之后断了（`ErrInterrupted`）、`ErrFailed`、超时、读连接出错；没收到最后那条结果就断了，或结果说失败、字节数对不上（决策 5“怎样算收完整”） | 删临时文件，`tries` 加 1，1 分钟、2 分钟后再试；第 3 次还不行就 `failed(worker_failed)` |
| 被导出抢走名额 | 转码的上下文被决策 3 取消 | 删临时文件，仍 `pending`，记 `yielded_at`，不计次数 |
| 磁盘空间不足 | 开始前按输出上限估算，会吃进数据卷要留的余量；或写临时文件时 `ENOSPC` | 删临时文件，仍 `pending`，`due_at` 设成 10 分钟后，不计次数，记一条警告 |
| 剪辑中心自己的存储出错 | 建目录、写、改名、查剩余空间或写库出错（不是 Worker 的错） | 删临时文件，仍 `pending`，10 分钟后再试，不计次数，记一条警告；不会因此记成 `worker_failed`（#942 评审） |
| 相册暂时连不上 | 打开原片时相册回不可用 | 仍 `pending`，1 分钟后再试，不计次数；整条队列也停 1 分钟，同下 |
| Worker 不在 | Worker 接下这段之前：连不上、名额满（`ErrUnavailable`、`ErrBusy`）；或是滚动更新时的旧版 Worker，回 `ErrInvalid` 且说不认识这个操作（`unknown operation`；别的 `ErrInvalid` 是这边请求有错，计一次失败） | 仍 `pending`，1 分钟后再试，不计次数，记一条警告。整条队列随之停 1 分钟，其间新加的视频、导出结束都不唤醒它：Worker 不在时只问一次、只记一条，而不是每分钟把到期的代理片挨个问一遍（#947 评审）。Worker 停了多久都不会把排队的代理片记成 `worker_failed`（#942 交叉评审；12-07 [决定](../decisions/2026-12-02-venus-cut-page.md#代理片转码92812-07)）。映射在 `internal/videocut/app/venusproxyworker.go`，`internal/videocut/videocut.go` 在 FFmpeg Worker 有 `proxy` 操作时把它交给队列 |
| 服务重启 | 启动时 | 删掉所有 `.incoming/`；库里 `pending` 的照常排队 |
| 删项目 | `DeleteVenusProject` | 表里的行随项目删；事务提交后，正在转的是这个项目就取消，再删 `proxies/<项目 ID>/`。队列刚取出这个项目的一段、还没拿到名额时删的，那次转码结束、发现这行已经没了，再删一次这个项目的目录（#942 评审） |
| 删账号 | `RemoveAccount` | 在事务里先列出这位成员的 Venus 项目 ID，提交后照删项目的做法处理 |
| 漏删的目录 | 服务启动时对一次账 | `proxies/` 下没有对应项目的目录删掉，照 `removeOrphanFilms` |

打开回收站里的视频，相册授权和彻底删除一样回“不在”（`internal/photos/grants_test.go`），`assetGone` 也不分；只有 `lookup` 能分出回收站（`GrantTrashed`），所以打开失败时再查一次。

每段转码开始、转完、失败、让给导出、等回收站各记一条日志：项目 ID、素材 ID、原片时长、用时、速度、失败原因，不记文件名。

## 代码放在哪

| 位置 | 内容 |
|---|---|
| `internal/ffmpegworker/proxy.go`（主干 PR） | `OpProxy`、`ProxyRequest`、读时长、命令拼接；分条发回加最后一条结果，照 `serveFrames`；客户端读到结果才算完；`protocol.go` 的 `Validate` 与时限；命令参数测试与真实 FFmpeg 测试 |
| `internal/videocut/db/` | `venus_proxies` 表与迁移；交来、取下一段、设状态、插队、让路、列出项目的代理片状态 |
| `internal/videocut/app/venusproxy.go` | `RunVenusProxies`、后台名额、边收边写与上限、`Proxies` 的默认实现、启动时的清理与对账；`Options.Proxies` 留给测试替换 |
| `internal/videocut/app/venusproxyfile.go` | 把分段 MP4 整理成普通 MP4（调用选定的 Go MP4 库），带 fuzz 测试 |
| `internal/videocut/app/venusassets.go`、`venusexport.go`、`venus.go`、`projects.go` | 交来时插一行；导出拿名额；删项目、删账号时删代理片 |
| `internal/videocut/app/venusmedia.go` | 去掉“owner is still to be decided”的注释；回 `ErrProxyNotReady` 时插队 |
| `api/components/videocut.yaml` | `proxy` 改回必填；`getVideoCutProxy` 加可选的 `prefetch` 查询参数；运行 `make api` 更新生成的类型 |
| `internal/videocut/app/store.go` | 启动时清理、对账，起 `RunVenusProxies` |
| `web/src/videocut/model/player.ts`、`model/media.ts` 的 `proxyURL`、素材列表的查询 | 决策 7：`pending` 不报失败，每 5 秒查，`ready` 就重载，`failed` 立刻报失败；预取的地址带 `prefetch=1`（决策 4） |

## 实施顺序

一个功能一个 PR（本分支），下面每项是一个子 issue，对应其中一个或几个提交。第 1 项是公共代码，单独提主干 PR。

| # | 子 issue | 内容 | 依赖 | 怎样验证 |
|---|---|---|---|---|
| 1 | [#933](https://github.com/zhongwater123/A-NAS/issues/933) | FFmpeg Worker 的 `proxy` 操作（主干 PR）：读时长、出分段 MP4、分条发回加最后一条结果；同时选定第 3 项用的 Go MP4 库 | 无 | 命令参数测试；真实 FFmpeg 转横拍、竖拍、HEVC 10-bit、短边不足 720、2 秒以内画面复杂的 1080p 各一段，ffprobe 核对规格；转到一半杀掉 FFmpeg，客户端回错误而不是正常结束；系统测试里经以动态用户运行的真实 Worker 转一段 |
| 2 | [#934](https://github.com/zhongwater123/A-NAS/issues/934) | 代理片状态与契约：`venus_proxies` 表与迁移、交来插一行、素材列表给 `proxy`、`Proxies` 的默认实现、`proxy` 改回必填、`getVideoCutProxy` 加 `prefetch` | 无 | 单元测试：状态、同一资产交来两次只有一行、`Open` 的三种结果与 Range；契约测试 |
| 3 | [#935](https://github.com/zhongwater123/A-NAS/issues/935) | 转码队列与收文件：`RunVenusProxies`、边收边写与上限、怎样算收完整、整理成普通 MP4（决策 5）、重试、回收站、磁盘满、重启清理、日志；先用假的转码接口和 FFmpeg 生成的分段样片测通 | 2；接真实转码要 1 | 单元测试：状态推进、各类失败、重启、半截流不变 `ready`；整理后 `moov` 在 `mdat` 之前，帧数、时长、关键帧与分段文件一致，坏输入回 `unreadable`；整理函数的 fuzz 测试 |
| 4 | [#936](https://github.com/zhongwater123/A-NAS/issues/936) | 和别的流程配合：导出让路、成片页插队（含预取排在后面）、删项目、删账号、启动对账 | 3 | 单元测试：导出取消正在转的那段、导出完它最先转；插队顺序与两层节流；带 `prefetch=1` 的请求排在正在看的后面；删项目、删账号后文件和正在转的任务都没了；对账删掉没有项目的目录 |
| 5 | [#937](https://github.com/zhongwater123/A-NAS/issues/937) | 网页：等待中的镜头转好后自动重载（决策 7） | 2 的契约 | 网页单元测试：`pending` 照设地址但不报失败、变 `ready` 后重载、变 `failed` 立刻报失败、预取带 `prefetch=1`、没有 `pending` 时不轮询 |
| 6 | [#938](https://github.com/zhongwater123/A-NAS/issues/938) | 验收：shared-dev 限 8 线程自测，实验 NAS 完整走一遍，记下用时 | 1–5 | 规格的验收证据；用时写进[调研记录](../research/venus-cut-preview-proxy.md) |

第 1 项要等维护者审，最先提；2、3、5 不等它，先用假的转码接口、替身和分段样片做。

## 考虑过的替代方案

- **Worker 直接写剪辑中心传来的可写文件**（本文第一稿）：剪辑中心收文件最简单。但违反不变量 16 与 ADR 0017，`ReadOnly` 会在发送前拦下；而且 Worker 是动态用户，经 `/proc/self/fd/N` 重开剪辑中心 0600 的文件会被拒绝，每段都转不出来（RonaldS-8 与 Codex 的评审）。没选。
- **照 `assemble` 先写进 Worker 的 memfd、转完整段回传**：能出 `+faststart` 的普通 MP4，和 #841 量的一样。但单段不限时长，4 GiB 的原片能转出几百 MB，计入 Worker 2 GiB 的内存上限，几路一起就会被杀。没选。
- **直接用分段 MP4 当代理片，不整理**：少一道工序、少写代码。但从中间开播要先找分段，#841 没量过这种文件，能不能 0.5 秒出画面没把握；而代理片本来就要整段转完才给网页，“边传边能播”的分段格式用不上。12-07 定收完后整理（[决定](../decisions/2026-12-02-venus-cut-page.md#代理片转码92812-07)）。没选。
- **放进剪辑中心的持久任务**：能复用租约、重试和重启恢复。但调度协程同一时刻只跑一步，转一套素材要二十多分钟，这期间别的项目的生成都得等。没选。
- **状态挂在 `venus_files` 上**：少一张表。但那张表整行保存，状态会被写回旧值；同一资产两行会转两次（评审意见）。没选。
- **导出来时等正在转的那段转完**：不浪费已转的部分。但 20 分钟的 4K 原片在 NAS 上约要 16 分钟，导出要跟着等这么久。选了停下重转，最多浪费一段。
- **插队时也停掉正在转的那段**：被要的那段能早几十秒。但正在转的往往也是同一批素材，停掉白费；导出才值得抢。没选。
- **按内容对象存、跨项目共用**：同一段视频在两个项目里只转一次。但 Venus 项目之间很少共用视频；按项目存，删项目时整个目录一删就行。没选。
- **只转成片用到的、不预转、只转浏览器播不了的**：#841 实测都达不到 M6-1，12-04 已否（[决定](../decisions/2026-12-02-venus-cut-page.md#预览的代理片12-04)）。
- **现在就做核显转码**：shared-dev 是 WSL2，打不开核显，测出来也代表不了 NAS；12-07 定部署到实验 NAS 后再做（[决定](../decisions/2026-12-02-venus-cut-page.md#代理片转码92812-07)）。

## 风险

- **整理工序**：剪辑中心要解析 Worker 交回的文件，而它来自用户上传的原片。应对：用成熟的 Go 库，整理前先过上限，失败按 `unreadable` 记，加 fuzz 测试。整理期间磁盘上同时有两份，整理完即删。
- **后台槽位被占得更久**：全机后台请求只有 2 个槽位，Venus 的转码或导出占 1 个（升级前没跑完的首版任务跑完前可能再占 1 个，见决策 3）。转码和相册的分析同时跑时，相册的缩略图、影视与音乐扫描要等，而一套素材要转二十多分钟。应对：每段是一个单独的请求，段与段之间别的后台工作能拿到槽位；在实验 NAS 上量缩略图和相册分析等了多久，太久再调槽位（[FFmpeg 槽位的决定](../decisions/2026-10-21-ffmpeg-worker-slots-and-memory.md)）。
- **耗时**：只用 CPU，30 分钟大疆 4K 素材在 NAS 上约 24 分钟（#841 按 8 线程推算）。Worker 的编辑操作只用 4 线程，又和分析同时跑，会更慢，4 线程没量过。30 分钟指标不包括代理片，但这段时间里成片页会有灰块，靠插队缓解。部署到 NAS 后做核显转码。
- **磁盘**：#841 量的代理片每分钟素材约 20–30 MB，一套 30 分钟的素材约 0.6–0.9 GB，存在数据卷，删项目时回收。
- **开发机和 NAS 不同**：shared-dev 是 24 线程的 WSL2，还和别人共用。自测时把容器限成 8 线程，耗时只看 NAS 上量的数。

## 关联

- 规格：[Venus 预览代理片](../specs/venus-preview-proxy.md)、[Venus 成片页](../specs/venus-cut.md)
- 技术设计：[成片页 · 决策 1](venus-cut.md#1-预览在网页里接着放代理片以配乐为时钟)、[剪辑中心 · FFmpeg Worker 的新操作](videocut-center.md#ffmpeg-worker-的新操作)、[剪辑中心 · 持久任务](videocut-center.md#持久任务)
- ADR：[ADR 0017](../adr/0017-run-the-media-center-through-the-file-broker.md)（Worker 只收只读描述符）、[ADR 0006](../adr/0006-use-a-managed-photo-library.md)（资产内容不可变）
- 决定：[预览的代理片（12-04）](../decisions/2026-12-02-venus-cut-page.md#预览的代理片12-04)、[代理片转码（12-07）](../decisions/2026-12-02-venus-cut-page.md#代理片转码92812-07)、[FFmpeg 槽位](../decisions/2026-10-21-ffmpeg-worker-slots-and-memory.md)
- 调研：[成片页预览的代理片](../research/venus-cut-preview-proxy.md)
- 代码：[`venusmedia.go`](../../internal/videocut/app/venusmedia.go)、[`venusexport.go`](../../internal/videocut/app/venusexport.go)、[`venusassets.go`](../../internal/videocut/app/venusassets.go)、[`db/venus.go`](../../internal/videocut/db/venus.go)、[`ffmpegworker/command.go`](../../internal/ffmpegworker/command.go)、[`ffmpegworker/client.go`](../../internal/ffmpegworker/client.go)、[`ffmpegworker/edit.go`](../../internal/ffmpegworker/edit.go)、[`ffmpegworker/admission.go`](../../internal/ffmpegworker/admission.go)、[`web/src/videocut/model/player.ts`](../../web/src/videocut/model/player.ts)
- issue：[#928](https://github.com/zhongwater123/A-NAS/issues/928)（父 issue [#689](https://github.com/zhongwater123/A-NAS/issues/689)）
- 实现 PR：[#943](https://github.com/zhongwater123/A-NAS/pull/943)（Worker 的 `proxy` 操作，第 1 项）、[#942](https://github.com/zhongwater123/A-NAS/pull/942)（第 2–4 项）、[#939](https://github.com/zhongwater123/A-NAS/pull/939)（第 5 项）；本文标“评审”的地方是这三个 PR 评审后改的做法

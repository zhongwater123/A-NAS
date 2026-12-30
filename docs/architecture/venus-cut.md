# Venus 成片页的技术设计

状态：draft
更新时间：2026-12-04

行为见[规格](../specs/venus-cut.md)。本文写成片页（PRD M5–M9）怎么做：现状、要定的几个做法、契约要改的地方、骨架要动的地方和实施顺序。剪辑中心的整体结构、网页分层与资源分级见[剪辑中心技术设计](videocut-center.md#venus-改版的网页结构)，这里不重复。

> 适用范围是 12-02 版。新版生成和成片页见[成片页 v0.2 定稿](../specs/venus-cut.md)。网页沿用播放器、编辑锁和服务端任务，精修页选中的镜头由 `useSelection`（`app/cut/selection.ts`）确定：停下时是播放头所在的镜头，播放中保持不变。确认前的候选和入点只在本次打开的页面中生效，导出使用已保存的时间线。

## 现状与前提

基线：`origin/videocut-center` 的 `a779d939`（2026-12-02）。

- **网页骨架**（[#690](https://github.com/zhongwater123/A-NAS/issues/690)，PR #698）：`screens/cut/CutPage.tsx` 已有顶栏、中区、检查器、三条轨的布局，每个功能一个 `<Slot id="M…">`；生成中态的段落轨、提示条、顶栏状态标签、窄窗口检查器由骨架维护。`app/` 里 `useEditor`（加锁、修订号、重放、提示）、`useCutStore`（选中镜头、当前段落、播放头、锁、页面状态、等待放入的槽）、`useTimeline`、`useSongStructure`、`useCandidates`、`useImported`、`useExport`、`useAssistant` 已有签名；`usePlayer` 只有播放头，没有播放。
- **样板链路**（[#699](https://github.com/zhongwater123/A-NAS/issues/699)）：M7-1 候选替换在 `screens/cut/ThisShot.tsx`，从点镜头到替换、撤销都在 MSW 替身上跑通，其他镜头操作照它写。
- **契约**（[#694](https://github.com/zhongwater123/A-NAS/issues/694)）：成片页要用的操作都已在 `api/paths/videocut.yaml`：时间线、编辑、撤销、候选、代理片、帧、已导入素材、助手、导出、成片下载。剪辑服务里全部回答 501（`internal/videocut/protocol/handler.go`），网页只在替身上能跑。
- **服务端可沿用的**：首版的出片管线 `internal/videocut/app/render.go`（逐镜渲染后拼接配乐）、相册的视频播放与缩略图、首版二次编辑的修改稿代码（`drafts.go`、`draftops.go`，[ADR 0041](../adr/0041-edit-venus-films-on-one-timeline-per-project.md) 说契约定下后改造或删除）。时间线、候选池、锚点与黑名单要按 Venus 的编辑模型重写。
- **[#709](https://github.com/zhongwater123/A-NAS/issues/709)（开始页与准备页）在同一批文件上**：它的方案 PR [#719](https://github.com/zhongwater123/A-NAS/pull/719) 改了设置与曲库，并已把检查器的“这一镜”改名为“分镜”（`3b7bb45f`）。#719 起初给失败原因加了 `song_unusable`、在 `screens/cut/` 加了换歌入口 `SongUnusable.tsx`；按 PRD v0.5 3.4 改成导入的歌不可用时自动换回导入前那首，契约里作品带 `song.replaced`，失败原因不含配乐不可用，成片页的提示组件是 `SongReplaced`（原待定 D6 已按 PRD v0.5 定）。#719 已合入，改名不再重复做。
- **PRD 12-02 版与骨架有出入**：检查器两个页签、导出中只在顶栏、M8-3 不做、段落互换、窗口下限等十几处，列在[规格](../specs/venus-cut.md#与现有文档契约骨架不一致的地方)。
- **前后端都由陈信做**（2026-12-02 定，原待定 D1，见规格的“已定”）。网页先在替身上做，服务端一个操作一个操作接上；导出这条线最先打通。

## 核心决策

### 1. 预览在网页里接着放代理片，以配乐为时钟

M6-1 要求点镜头半秒内开播、连续播 10 条无黑场、音乐不断，而且不渲染。做法沿用首版二次编辑的粗预览（[剪辑中心技术设计 · 粗预览](videocut-center.md)）：

- 配乐用一个 `<audio>`，从 `getVideoCutSongAudio` 取（支持 Range；不是 MP4 或 WAV 的歌取到的是[播放副本](venus-start-prepare.md#播放副本)）；它的 `currentTime` 换算成成片时间就是播放头。
- 当前镜头和下一镜的 `<video>` 交替，下一镜提前载入代理片（`getVideoCutProxy`）并跳到 `from`。以配乐时间为准切换，不等 `seeked`。`speed` 小于 1 的镜头设 `playbackRate`。播放器最多保留六个元素以复用已经载入的代理片。暂停且当前请求空闲时，逐个预载当前段落已转好的其他代理片。切换时优先复用已经出画的元素。播放时先保证当前和下一镜，两者都够放了，再逐个载入再后面的两镜（跨段落也载）：只提前一镜时，一段视频只有一小节的时间载入，慢一点就错过切点；这时载入的镜头从转场开始的位置载，不从入点载；暂停时已在入点预载好的，轮到它是下一镜时再挪（[调查](../investigations/2026-12-08-videocut-preview-seeks.md)）。
- 配乐被浏览器或系统从外面暂停、播放时，成片跟着走；`pause`、`play` 事件到得比动作晚，所以只看配乐此刻是不是在放，不照事件一条条执行，否则“暂停后立刻恢复”会让播放器反复暂停、播放，停不下来。
- **放慢的边界**：浏览器的 `playbackRate` 只支持约 0.0625–16，超出会抛 `NotSupportedError`。预览里 `speed` 低于 0.0625 的镜头不播放，按配乐时间逐帧定位画面（`model/player.ts`），速度与成片一致；导出渲染用 FFmpeg 的 `setpts`，不受这个限制（见决策 6）。所以契约的 `speed` 只要求大于 0。
- **转场**（[规则](../specs/venus-pick-by-pictures.md#9-转场)）：播放时，下一镜的 `<video>` 直接停在转场开始的位置；暂停或跳转时停在入点的，等当前镜头够放了就挪过去，最迟在转场开始前 1 秒挪（那一小段可能还没载入，挪晚了赶不上转场）；转场中两个 `<video>` 一起播，新画面叠在上面，样式由 `lib/transitions.ts` 按进度算，和导出用的 FFmpeg `xfade` 同一套公式。切点后换到前台的还是这个元素，不重新定位。从切点前一点开始播、没来得及挪的，在入点等配乐到了再走；挪晚了，或前一镜一直没有画面、错过了转场开头的，也回到入点等；到切点还没叠上的，直接切并定位到镜头该在的位置。往回跳时还留在屏幕上的画面不挪。两个画面都垫黑底，比例不同的黑边处不透出另一个。代理片没有声音，可能比原片登记的时长短一点，放完就停在最后一帧，不再调用 `play()`（那会从头放）。
- **片尾渐黑**（[规则](../specs/venus-pick-by-pictures.md#9-转场)）：导出是最后一段上的 FFmpeg `fade`，预览是前台 `<video>` 的 CSS `filter`，由 `lib/transitions.ts` 按播放头算（`litAt`、`dimmed`），时长两边各有一个常量（`endingFade` 与 `ENDING`），一起改。变亮要等跳转的 `seeked`：跳转完成前屏幕上还是原来的画面，提前恢复会闪一下最后一帧；跳转时留在屏幕上的画面也保持自己的亮度。
- **配乐淡入淡出**（[规则](../specs/venus-pick-by-pictures.md#9-转场)）：导出是 FFmpeg `afade`（默认曲线，直线），预览按播放头改 `<audio>` 的 `volume`（`lib/songFade.ts` 的 `songGain`），时长与 `internal/ffmpegworker/edit.go` 的 `filmFadeIn`、`filmFadeOut` 一起改。音量随播放头一起写：页面隐藏时没有动画帧，靠 `timeupdate`（每秒约 4 次）继续淡出，只是台阶粗一些。没有用 Web Audio：它的输出另有延迟，会动到以配乐时间为准的卡点。跳转时变轻立刻生效，变响等 `seeked`，免得漏出一下原来位置的声音。
- 播放头写进 `useCutStore`，每帧都变，所以只有三条轨的指针和时码订阅它。`usePlayer` 现在的签名会返回 `playhead`，用它的播放器组件就会每帧重画；骨架调整时去掉这个返回值，播放头只经 `useCut((s) => s.playhead)` 按需订阅。播放器、`<video>` 与 `<audio>` 都是页面级资源（`app/shell/resources.ts`），离开成片页时释放。
- 时间线变了（编辑、撤销、换序）时，从 `changedSlots` 的第一个开始重放；正在播的就是那一镜时从它的起点重放。
- 这一镜的画面还没出来时显示灰块“加载中”，配乐不停；这一镜轮到显示后满 10 秒（暂停也算）还没出画面，换成“这段画面加载失败”+“重试”，“重试”给代理片地址加一个变化的参数、只重拉这一镜；同一镜在本次打开内失败到第 3 次起提示“多次失败，请联系我们”。断网时（浏览器离线，或项目、时间线请求连续 2 次在网络层失败，`app/shell/network.ts`）不逐镜报错，顶栏下一行“网络中断，请重试”；从第一次网络层失败起画面就不再计失败，确认断网时收回前台这一镜刚报的失败（[决定记录](../decisions/2026-12-02-venus-cut-page.md)第 10、11 条）。

这块逻辑放进 `app/player.ts` 的 `usePlayer`（签名只去掉 `playhead`，其余补全；[MVVM 第 6 步](../specs/videocut-web-layers.md)起在 `app/cut/player.ts`，页面经 `useCutScreen().player` 取），播放引擎本身在 `model/player.ts`（[MVVM 第 5 步](../specs/videocut-web-layers.md)）；`M6-1` 插槽里只放画面、传输行与全屏按钮。

**预览的画面从哪来**：所有素材都预先转成 720p、H.264、30 帧、无声的 MP4 代理片，照 PRD v0.4“代理片一律转 H.264”。依据是第 0 步（[#841](https://github.com/zhongwater123/A-NAS/issues/841)）的实测（调研记录 `docs/research/venus-cut-preview-proxy.md`，随 #841 合入），2026-12-04 用户（陈信）定“照 PRD 全部预转”（[决定](../decisions/2026-12-02-venus-cut-page.md#预览的代理片12-04)）。

- **实测结论**：不预转达不到 M6-1 的“0.5 秒内出画面、连播不黑”。三套评测素材 103 分钟里约 71 分钟是 4K HEVC，Edge 解不了，直接播 29 段全部失败；走相册即时转码开播 1.8–2.8 秒，连播每段黑 0.4–1.4 秒；1080p H.264 原片直接播开播中位数 0.70 秒，连播仍有黑场。720p 代理片开播中位数约 0.13 秒，连播 10 段每段只黑 9–56 毫秒。
- **做法**：代理片的编码参数照 #841 的复现命令（libx264 veryfast，crf 23，最高 4 Mbps，每秒一个关键帧）；文件和 #841 实测的一样是索引在开头的普通 MP4（Worker 出分段 MP4，剪辑中心收完再整理），格式与缩放见[代理片技术设计](venus-preview-proxy.md#5-ffmpeg-worker-的-proxy-操作与文件格式)，存剪辑服务的项目目录，删除作品时一起删。`getVideoCutProxy` 只回代理片；代理片还没转好时回 `proxy_not_ready`（409），转失败回 `proxy_failed`（409）。`<video>` 读不到失败原因，所以每段素材的代理片状态放在已导入素材列表（`VideoCutProjectAsset.proxy`：`pending`、`ready`、`failed`），网页据此把还没转好的镜头显示成灰块“加载中”。剪辑服务还没做代理片时素材不带 `proxy`，网页当作已经转好、直接去拉，拉不到再按 M6-1 显示“加载中”，10 秒后显示“这段画面加载失败”（12-04 用户定）；转码做好后 `proxy` 改回必填。读的一侧已做（第 10 步，#885）：`getVideoCutProxy` 经 `internal/videocut/app/venusmedia.go` 的 `Proxies` 打开代理片（支持 Range），10a 实现这个接口、在 `app.Options.Proxies` 交给剪辑服务即可；没有它时每段都回 `proxy_not_ready`。FFmpeg Worker 现在没有“转成文件存下来”的操作（`stream` 是边转边播，见 `internal/ffmpegworker/protocol.go`），要另提主干 PR（第 10a 步）。
- **外部依赖与往后放的**（2026-12-04 用户定，见[决定](../decisions/2026-12-02-venus-cut-page.md#预览的代理片12-04)）：① **转码的实现不归成片页**：PRD 写的是上传阶段就转，属于预处理，负责人待定（由审核人与总负责人定）；成片页只负责契约（素材的 `proxy` 状态、没转好时回 409）与网页的灰块“加载中”。② **硬件转码的实测往后放**：按 #841 推算，每套素材在 NAS 上用 CPU 全部转完要 19–25 分钟，30 分钟素材约 24 分钟，还会和分析抢 CPU，“上传完到成片可看 ≤30 分钟”有风险；核显（Quick Sync）硬件转码以后再测。导出优先、代理片占不占剪辑中心那 1 个后台名额，由转码的负责人定。

### 2. 检查器改为“助手 / 分镜”两个页签（要改骨架）

骨架现在按“有没有选中镜头”在 M7 与 M8 之间二选一；PRD 12-02 版要两个页签、在助手页签时选中不丢。做法：

- `useCutStore` 加一个 `inspectorTab: "assistant" | "shot"`。点镜头卡写 `selectedSlot` 并切到 `shot`；点页签只写 `inspectorTab`；取消选中时切回 `assistant`。
- `CutPage` 的 `Inspector` 按 `inspectorTab` 选 `M7` 或 `M8`，生成中仍是 `M5-2`；窄窗口的图标栏就是这两个页签。
- 分镜底部的输入框去掉（M8-3 不做），助手只在助手页签；选中镜头时助手输入框上方显示“针对第 N 镜”。
- 助手的对话放进 `useCutStore`（技术设计已定“存在成片页的共享状态里”，但字段还没有），切页签不丢、离开成片页清空。
- 候选拖到镜头卡的拖放数据格式由骨架定在 `app/`（技术设计已定，代码还没有），助手与镜头轨按同一格式读写。

这是骨架代码（`app/cutStore.tsx`、`CutPage.tsx`、`app/` 的拖放格式；[MVVM 第 6 步](../specs/videocut-web-layers.md)起在 `app/cut/cutStore.tsx` 与 `app/cut/drag.ts`），按 [web/src/videocut/AGENTS.md](../../web/src/videocut/AGENTS.md) 单独一个子 issue，由骨架负责人审。“分镜”的改名 #719 已做。

### 3. 导出中只在顶栏显示（要改骨架）

PRD 12-02 版去掉导出中的横幅。顶栏的状态由外壳按项目状态写，所以由骨架在顶栏留固定位置，按原型的顺序“小字·反馈·下载·导出”：`M9-2` 插槽放导出中的小字，`M9-3` 放“反馈”，`M9-1` 放“下载”链接和“导出”按钮（固定最小宽度）。小字原来也放在 `M9-1` 里，那样排不出原型的顺序，12-04 用户定小字单独一个插槽；顶栏下沿的 2 px 进度线由 `CutPage` 按项目的导出进度画；去掉 `mode === "exporting"` 时的覆盖层（原来盖在页面上的那个 `M9-2` 插槽；现在的 `M9-2` 在顶栏里），检查器、时间轴、右侧栏的变灰由 `ActionLock` 和页面状态做。

骨架 `app/events.ts` 里另外几处提示条也按 PRD 12-02 版改（这个文件在 [MVVM 第 1 步](../specs/videocut-web-layers.md)拆掉了：只做一次的事在 [`app/shell/workAnnouncements.ts`](../../web/src/videocut/app/shell/workAnnouncements.ts)，导出失败的 `useExportFailure` 在 [`app/cut/export.ts`](../../web/src/videocut/app/cut/export.ts)，它们发的事件由 [`Announcer.tsx`](../../web/src/videocut/Announcer.tsx) 说成 toast），[剪辑中心技术设计](videocut-center.md#venus-改版的网页结构)“提示条”一节同步改：

- 排队中：不走提示条，由 M5-1 的估时行显示。
- 导出后的手动下载（成片页开着时的补救、成片页没开时完成的导出）：不走提示条，用“导出”左侧的“下载”链接；自动下载后的提示改用 toast，且总带“点此下载”，因为浏览器悄悄拦下下载时页面收不到信号，不做拦截检测（2026-12-02 用户（陈信）定，见规格“待定”下的“已定”）。
- `useExportFailure`：每次失败都带“重试”，3 次起再加“多次失败，请联系我们”，不再在第 3 次后去掉重试。

导出进度与估时契约里没有，加在项目上（见[接口变更](#接口变更)）。

### 4. 助手的回复由服务端归类，句子由网页按模板写

M8-6 要求提示句逐字固定、空由程序填、不让模型自由写；M8-5 的一句话结果也有固定格式；M8-7 要按条记赞踩。做法：

- 服务端回复带 `id`（赞踩用）和 `kind`：`results`（候选组）、`answer`（问答的事实字段）、`unsupported`（带类别）、`guide`（带操作）、`fallback`、`none_found`、`search_unavailable`。检索服务不可用不是错误：搜索类的话照常回 200，`kind` 为 `search_unavailable`，问答照常，网页不关输入框。
- 网页按 `kind` 和类别从 `ui/messages/cut.ts` 取 PRD 附录 A.3 的定稿句子，用作品上的 `{标签}` 与答案字段填空。问答的“第 3 镜：11 月 20 日 14:32 拍，源素材 12 秒，画面是……”由网页拼，日期时间用 `Intl`。
- 意图判定放服务端：不用关键词规则，每句话经成员的 Hermes 交给 DeepSeek，模型调一个工具就是归的类；模型用不了回 503 `assistant_unavailable`（2026-12-04 用户定，规格 D3）。做法见[助手的服务端技术设计](venus-assistant.md)。

这样文案只在网页一处，改文案不动服务端；服务端的回答是结构化的，能直接写测试和存档。

### 5. 赞踩与消息存在剪辑服务

M8-7 要一张反馈表（作品 id、消息 id、赞或踩、原因、文字、时间）和每条消息的存档（原文、识别的意图、回复形态与内容、耗时），产品能导出 CSV。不走 A-NAS 反馈组件。放剪辑服务自己的库：新加两张表，迁移带 Down；删除作品时一起删。CSV 用[决策 7](#7-埋点与存档的-csv) 的命令导出，消息和赞踩分两张，不做页面（规格 D4，2026-12-04 用户定）。表结构见[助手的服务端技术设计](venus-assistant.md#5-存档赞踩导出存在剪辑服务)。

### 6. 导出沿用首版的渲染流程，但 FFmpeg Worker 要先改（公共代码）

`render.go` 已经能按镜头逐段从原片渲染、拼上配乐并校验，流程沿用：从当前时间线的快照出 1080p，每镜按 `from`、`to`、`speed` 与 `fitted` 取段，进度按已渲染的镜头数计；渲染好的文件存在项目里，`getVideoCutFilm` 带 `Content-Disposition` 下载，文件名是作品名.mp4；失败原因映射到服务繁忙、空间不足、渲染失败。

但实际出片的 FFmpeg Worker 现在满足不了 PRD，要先改：

| 现在 | 要改成 | 位置 | 哪一步 |
|---|---|---|---|
| 成片尺寸写死 `FilmWidth = 1920`、`FilmHeight = 1080` | 按作品比例出横屏 1920×1080 或竖屏 1080×1920 | `internal/ffmpegworker/edit.go` | 11a（主干 PR） |
| 方向不符只有黑边与 `Blurred`（模糊填充） | 加居中裁切（PRD M4-2） | 同上 | 11a |
| 放慢最多 2.5 倍（`slowest = 2.5`） | 不设上限，用 `setpts` 放慢到填满卡位（PRD 3.1）；导出不定格，定格只在网页预览里（决策 1） | 同上 | 11a |
| 剪辑服务也写死成片尺寸，出片后按 1920×1080 校验，竖屏会被判失败；放慢超过 2.5 倍也判失败 | 按作品比例校验；去掉放慢上限 | `internal/videocut/domain/timeline.go:16-17`、`internal/videocut/app/render.go:303`、`:526` | 11（剪辑中心代码，不进主干 PR） |
| 剪辑服务按 16:9 判断方向不符（`domain/timeline.go:27-28` 的 `Narrow`），`render.go:467` 据此设 `Blurred` | 按作品比例判断方向不符，方向不符的走居中裁切，不再设 `Blurred` | `internal/videocut/domain/timeline.go:27-28`、`internal/videocut/app/render.go:467` | 11 |

**第 11 步的做法（#886；规格没写死的默认做法用户 12-05 定，见[决定](../decisions/2026-12-02-venus-cut-page.md#导出88612-05)）**：

- **一次导一个，和生成各走各的**（[Venus 规格“排队”](../specs/venus.md#排队)：生成和导出各自一次只处理一个项目）：导出不进持久任务表，作品带导出的几列（何时要的、何时开始渲染、已渲染几镜、失败原因与连续失败次数、成片的大小与时长），剪辑服务另起一个导出循环（`app/venusexport.go` 的 `RunVenusExports`），按要的先后一次渲染一个。别的作品正在渲染时，后来的 `exportProgress.queued`。服务重启时正在渲染的导出从第一镜重来，不算失败。
- **出片**：读当时的时间线（导出中只读，所以就是快照），按镜头逐段渲染（`domain.VenusSegments`：每镜帧数按起止各自取整，首尾相接；`speed` 小于 1 时放慢 `1/speed` 倍，不设上限；`fitted` 的镜头居中裁切；竖屏作品出 1080×1920），有转场的镜头从提前半个转场处开始，前一镜在那里结束，那一段由同一个请求带上前一镜的视频混出来，所以各段仍首尾相接、直接拼；最后一镜淡出 1 秒，再按生成时 `venus-song` 那一步定的段落起点拼配乐，按作品比例校验尺寸与时长。成片放在剪辑服务的 `films/<作品 id>.mp4`，再导出时整个替换；删除作品时删掉，账号删除留下的由清扫删。
- **进度与估时**：进度按已渲染的镜头数，拼配乐和校验时停在 99；估时是已渲染镜头用的时间按剩下的镜头数摊开，第一镜渲染完之前没有估时。
- **失败原因**：剪辑服务的盘放不下（预检或写盘时 `ENOSPC`）是 `no_space`；FFmpeg Worker 或相册连不上是 `busy`；其余（素材已不是生成时那段、时间线 Worker 渲染不了、成片校验不过）是 `render_failed`。失败后上一次的成片还在、仍可下载。不自动重试，由成员点“重试”。
- **没改首版**：首版的 `renderClip` 仍按 `Narrow` 设 `Blurred`，因为 Venus 的方向不符由时间线的 `fitted` 决定（编排按作品比例算），不经过 `Narrow`；首版填槽校验的放慢上限已去掉。示例作品的导出与成片下载归 #852 G7：成片预先渲染好装在 NAS 上，导出回示例本身、不渲染（[编排技术设计决策 9](venus-generate.md#9-示例作品g7)）。

**第 9b 步的做法（#884；规格没写死的地方用户 12-05 定，见[决定](../decisions/2026-12-02-venus-cut-page.md#编辑与撤销88412-05)）**：

- **规则是纯函数**：替换、删除、调整入点、放入、换序都在 `domain/venusedit.go`，按规格 M6-3、M7-1–M7-4 与 PRD 3.1 写，每条规则有单独的测试。候选和黑名单按卡位存放，换序时跟着镜头走；候选列表每次按卡位长度重新取段，长度对得上的保留原来的入点（换下再换回）。
- **修订号与撤销**。编辑、撤销和重做都校验 baseRevision 并产生新修订。服务器跨刷新保留最近 32 步，可逐次撤销与重做。新编辑清空重做分支。undo_json 和 redo_json 顶层沿用旧时间线结构，较早快照放在可选的 older 数组中，兼容现有单步记录。降级后旧程序只能恢复栈顶一步。
- **精修候选**。精修页的候选见下面的[推荐标签与精修候选](#推荐标签与精修候选)。读不到窗口向量时退回这里的做法：按作品实时授权、原对象身份和时长筛选，以规划画面与前后镜头的向量相似度排序，降低相邻重复的优先级，相近时优先原速、未用素材；连排好的顺序也没有时，按使用情况、原速和可用时长补充。排除当前素材，按素材去重后最多返回六项。关键词匹配先用既有相关性门槛筛选，再结合镜头的推荐顺序。手动拖入保留目标镜头长度，入点超过范围时移至最晚起点，过短则慢放。调序时镜头携带时长、倍率和入点，重新计算镜头及段落切点。
- **从哪里找素材**：放入素材和带命中帧的替换，从这个作品最近一次生成任务的 `analysis`、`catalog` 两步结果里读视频时长、方向和卡片；放入用卡片里离视频中点最近的那个 beat，从中点取段。生成时没进目录的视频会被拒（`edit_refused`）。
- **导出**：导出中不能改；编辑、撤销、重做成功后状态回到已完成，并清掉上次导出成片的几列，不再给下载链接，要重新导出（M9-1）；成片文件留到下次导出覆盖。

#### 推荐标签与精修候选

行为见[规格](../specs/venus-candidate-tags.md)。规则是纯函数，在 `domain/venustags.go`；读写与后台计算在 `app/venustags.go`；词表 `domain/venustags.json` 由服务端内嵌、网页直接引入。

- **分两半**。慢的一半在后台：87 种说法各搜一次，存下每个标签有哪些片段、多像、在哪一秒最像。快的一半在读的时候：数量、用没用过、排除、排序都按最新的时间线、授权和好看分现算，不存。
- **什么时候算**。`catalog` 一步做完就开始，与打分、排片并行，任务不等它，也不因它失败（`step.then`）。打开精修页时没有、过期，或有视频刚补齐画面向量、刚从回收站恢复，也在后台算。过期看 `venus_tags.key`：目录这一步的输入摘要加词表内容，所以改词表不用另外升版本。一次只算一个作品，同一个作品只算一份。
- **失败**。日志写作品编号、哪一步和原因，`journalctl -u anas-videocut` 可见。失败后 30 秒内不重试，免得开着的页面每 2 秒一问就重来一次；这时有以前算好的就照样显示。
- **取全**。相册每种说法最多答 200 个窗口。答满（目录里没有的窗口也占位）且最后一个仍过线时，把视频按窗口数对半分开再查，直到每一份都取全或只剩一段视频（相册的[视频名单](vector-index.md#剪辑中心的窗口集合)）。
- **两条线不另写**。说法算不算数由计算 Worker 的 `picture_gate` 判断，用的是检索自己的 `PEAK`；单个画面用 `SearchBeat.KeepSegment`。
- **像不像**。片段的平均窗口向量从相册读一次，留在内存里（400 段视频，约几 MB），不写进数据库：分析归相册（[ADR 0038](../adr/0038-keep-montage-media-in-the-photo-library.md) 决定 2）。成片时排候选已经读过，所以做好后直接进来不用再读。共享服务器上测过 200 段视频：从相册的库里读全部向量约 0.1 秒（7000 个窗口），排一个镜头约 4 毫秒。一次最多等 3 秒，超时退回规划的顺序，读到的留给下一次。
- **搜大词**。精修页的搜索（`distinctAssets`）先看整句是不是标签；标签在算时最多等 5 秒，剩下的时间留给普通搜索，合计不超过搜索框的 [25 秒](venus-assistant.md#9-多轮初版单句对话按一次打开管理)。给的是标签的画面时回答里带标签名（`group.tag`），网页据此显示，不自己猜。助手对话里的找片段不变。
- **对相册的影响**。每次检索算“有人在用相册”，之后 5 分钟相册自己的后台整理让路（[三类工作](photo-ai.md#门控与三类工作)）；剪辑素材的分析不受这条约束，只和它轮流用 AI Worker。没有在实机上量过。

`internal/ffmpegworker/` 不在剪辑中心的目录里，按[剪辑中心分支规则](../development/videocut-center-branch.md)属于“公共代码：改动”：从 `main` 拉分支、PR 提到 `main`，带自己的测试。`main` 上首版的出片（`internal/montage/render.go:548` 用 `SegmentRequest`、靠 `Blurred` 判断模糊填充，`:608` 按 1920×1080 校验）也在调用它，所以新加的字段（成片尺寸、居中裁切）都要可选，不填时保持横屏 1920×1080 加 `Blurred`，首版的行为不变；放慢上限放开后，首版传的倍数仍在原范围内，行为也不变。合入后同步进 `videocut-center`，第 11 步才用。`render.go` 与 `domain/` 是剪辑中心代码，在第 11 步改。代理片要加的新操作另开一个主干 PR（第 10a 步），11a 不等它。

### 7. 埋点与存档的 CSV

成片页的用户侧埋点（[#877](https://github.com/zhongwater123/A-NAS/issues/877)，规格[埋点](../specs/venus.md#埋点)）与助手的存档（第 12 步）都存剪辑服务自己的库，都用同一条命令导出 CSV，不做看板（T4）。

**上报**：`POST /projects/{id}/events` 一批最多 100 条，整批按契约检查，有一条不合就整批回 400、一条不存；同一成员、同一作品的同一个 `requestKey` 再来回 204 不再存（网页断网重发用同一个键）。别人的作品、不存在的作品回 404；示例作品照收，按成员分开记。请求体上限用通用的 1 MiB，网页一次最多发 60 KiB。

**存储**：表 `venus_events`，一条事件一行：成员、作品、批次键、批内序号、事件名、浏览器时间（统一存成 UTC）、`data` 原样存 JSON、服务端收到的时间。“第几次导出”不存，导出 CSV 时现算。事件名与字段名不写死，新加的操作不改服务端。

**工作流**：导入、设置、上传、分析、生成和建作品也写入 `venus_events`，其中服务端事件与业务状态一起提交。上传中断的 `upload.fail` 区分主动离页（`interrupted`）、租约超时（`lease_expired`）和传输停滞（`stalled`）。未创建作品的导入事件使用临时草稿 ID，创建后通过 `venus_import_drafts` 关联。 `venus_workflow_counters` 按成员累加创建次数，删作品时保留计数，删账号时清理。

**第几次导出**（[成片页决定](../decisions/2026-12-02-venus-cut-page.md#埋点的服务端部分87712-05)第 33 条，按作品累计见第 32 条、随网页部分的 PR 合入）：网页不发，服务端也不在收到时编号，而是导出 CSV 时按当时库里的全部事件现算。服务端只认网页 `track.ts` 定的导出事件名：所有 `export.` 开头的事件取这个作品（示例按成员）截至该事件发生时的 `export.start` 数；带 `reused: true` 的开始不计数（[12-11 的决定](../decisions/2026-12-02-venus-cut-page.md#12-11-的决定)），没有计数就留空。按浏览器时间数，又是导出时才数，所以网页并发发出的批次、关页面时先发的最新批次、失败后带原键重发的批次，不管哪个先到，序号都一样（第 1 轮评审必须改第 1 条）；发生时间相同的几个开始拿同一个序号。

**删除**：作品的行一删，触发器带走它的埋点，删除作品、跳过最后一个文件、账号删除哪条路径都一样；示例没有作品行：成员删示例时删这个成员自己在示例上的埋点，账号删除时删这个成员全部的埋点（决定第 34 条）。

**导出命令**：`anas-api videocut-export <表名>`，把一张表写到标准输出，在 NAS 上以剪辑服务的身份运行，读 `ANAS_VIDEOCUT_ROOT`（默认 `/srv/a-nas/data/videocut`）下的库：

```sh
sudo -u a-nas-videocut /usr/lib/a-nas/anas-api videocut-export events > events.csv
```

- 只读打开库，不迁移、不写，服务开着也能导；不带表名或表名不认识时打印用法并列出所有表。
- 文件开头带 UTF-8 的 BOM，Excel 直接打开中文不乱码；时间是 UTC 的 ISO 8601。
- 表登记在 `internal/videocut/app/csv.go` 的 `CSVTables`：名字、一行说明、写表的函数（拿只读的 `*db.DB` 和 `*csv.Writer`）。`WriteCSV` 统一负责开库、BOM 与刷新，各表只写表头和行。
- `events`：固定列 `project_id`、`user_id`、`request_key`、`position`、`name`、`at`、`received_at`、`export_number`，后面每个出现过的 `data` 字段一列（`data.<字段名>`），按字段名排序，事件没有的留空。行按作品、成员、发生时间排。
- 成员或网页写的文字（事件的 `request_key` 与 `data` 里的文字、助手存档的原话、搜索词、错误与评价）以 `= + - @`、Tab、CR 或它们的全角形式开头时，前面加 `'`，防表格软件当公式执行（#837 评审）；数字照写。
- 助手存档（第 12 步）在 `CSVTables` 里加自己的两张表（名字由第 12 步定），不另起命令；谁后合入谁 rebase 解这一处冲突。

## 接口变更

改 `api/paths/videocut.yaml` 与 `api/components/videocut.yaml` 后运行 `make api`，同步改 `web/src/videocut/mocks/`。等 #719 合入后在它的基础上改。

| 地方 | 现在 | 改成 | 为什么 |
|---|---|---|---|
| `VideoCutShot.musicBeats` | 1–2 拍（#719 的契约里也还是“拍”） | 改名 `bars`，1–2 小节；由本方案第 1 步改，#719 不改 | 卡位按小节切；分镜面板显示“2.0 秒·1 小节” |
| `VideoCutShot.speed` | 最小 0.5 | 只要求大于 0；说明里写明预览低于 0.0625 时按 0.0625 放再定格，导出不受限 | PRD 3.1 不设放慢下限；浏览器 `playbackRate` 的范围（决策 1） |
| `VideoCutEdit` 的 `reorder_parts` | “把一个段落的镜头搬到另一个段落的位置” | 两个段落的镜头内容互换，各按对方的卡位重灌；候选、黑名单与锚点跟着镜头走。多出的卡位按规格 M6-3 的规则从搬进来这组镜头的候选里轮流补，补不满的用这组原片的另一段时刻填上、不带候选；少了的按卡位顺序从末尾去掉、锚点优先保留，去掉的镜头连同候选与黑名单一起去掉，撤销时一并恢复。回答的时间线里带上没补到新素材的卡位，网页据此提示 | PRD 3.1、M6-3 |
| `VideoCutShot` | 没有原片时长 | 加 `sourceDuration` | M7-2 的时间条按原片整段等比，“源素材 0:14” |
| `VideoCutPart.label` | 前奏 / 主歌 / 副歌 / 尾奏 | 段落名（内容词或“段落 N”），另加 `section` 保留歌的结构段 | PRD 3.1 段落名 |
| `VideoCutSongStructure` | 没有强度与拍点 | 加 `energy`（等间隔采样的强度，0–1）与 `beats`（拍点秒数） | M6-4 强度面积图；M6-2 上沿的拍点刻度 |
| 候选的说明 | 排除方向不符、与相邻同一原片 | 方向不符的排后；同一原片的其他片段可以在；排除已在片中的同一片段与黑名单 | PRD M7-1 |
| `VideoCutEdit` 的 `replace` | 只有 `beat` | 加可选 `at`（命中帧在原片里的秒数） | 搜索放入以命中帧为中心取段 |
| `VideoCutFailure` | 原因含 `network`，`retries` 最大 3 | 生成失败原因：`busy`、`corrupt_file`、`too_few_assets`、`service_down`（没有配乐不可用：开始生成后导入的歌不可用时歌被换掉，作品带 `song.replaced`，PRD v0.5 3.4；内置歌被移出曲库这次按 `service_down`，#852 J4）；`retries` 不设上限 | PRD M5-3：重试不限次，3 次起提示 |
| `retryVideoCutProject` 的说明 | 第 4 次重试回 `too_many_retries`（409） | 去掉这一条，任何次数都能重试 | 同上 |
| `VideoCutExportFailure` | 用生成失败的原因 | 自己的原因：`busy`、`no_space`、`render_failed`；`retries` 不设上限 | PRD M9-4 |
| `VideoCutShot.fitted` 的说明 | 居中放、两侧模糊填充 | 居中裁切 | PRD M4-2 |
| `VideoCutProject` | 没有导出进度 | 加 `exportProgress`（`percent`、`remainingSeconds`，排在别的作品导出后面时 `queued`） | M9-2 的进度线与“约 N 分钟”；导出一次一个（PRD 3.4），排队时小字写“排队中·上一条完成后自动开始”（#850，待产品确认） |
| `VideoCutProject` | 没有助手的{标签} | 加 `tag` | M8-1 开场白与提示句的填空 |
| `VideoCutAssistantReply` | `text` + 多组、每组 12 张 | `id`、`kind`、可选的 `group`（标题与最多 6 张，每张带命中帧 `at`）、`answer`、`category` | 决策 4 |
| 新增 `POST /projects/{id}/assistant/{messageId}/rating` | 没有 | `{rating: up | down | none, reasons?, text?}` | M8-7 |
| `askVideoCutAssistant` 的说明 | 提到“这一镜”的输入框与 M8-3；检索不可用回 `search_unavailable`（503） | 删去 M8-3；`slot` 是选中的镜头或播放头所在的镜头；检索不可用改为回复的 `kind`，不再回 503 | M8-3 不做；M8-5 的当前镜头；M8-1 问答照常 |
| `VideoCutAssistantStatus.search` 的说明 | 不可用时页面关掉输入框 | 不可用时输入框照常，只有搜索类回不可用 | PRD M8-1 |
| 新增 `POST /projects/{id}/timeline/redo`、`VideoCutTimeline.canRedo` | 没有，规格写“不做重做” | 与 `timeline/undo` 对称，没有可重做的回 `nothing_to_redo`（409）；`canUndo`、`canRedo` 只当上限，“这次打开能不能撤销、重做”由网页记；`undoVideoCutTimeline` 写明撤销每种编辑还原什么 | PRD M6-5；12-04 决定第 1 条 |
| `VideoCutProgress.percent` | 必填 | 可选，编排开始前不给，网页显示“—” | PRD M5-1；12-04 决定第 2 条 |
| `VideoCutAssistantUnsupported` | 四类 | 加 `location`、`identity`、`project_stats`，回“初版不支持{类别}。” | PRD M8-5；12-04 决定第 3 条 |
| `exportVideoCutFilm` 对示例作品 | `sample_read_only`（403） | 成片预先渲染好，回示例本身、不进入导出中，网页直接下载 | PRD v0.5；12-04 决定第 4 条 |
| `VideoCutEdit` 的 `remove`、`place` 的说明 | 只写补位、放进卡位 | remove 补位成为锚点、被删的片段进这个卡位的黑名单；place 从视频中间取段、成为锚点、换下的片段进候选第一位 | PRD 3.1；12-04 决定第 5 条 |
| 新增 `POST /projects/{id}/events`、`VideoCutEvent` | 没有，11-27 定了埋点先不做 | 成片页用户侧埋点批量上报，事件名不写死，删除作品时一起删 | PRD 3.6；12-04 决定第 6 条 |
| `VideoCutProjectAsset.proxy`、`getVideoCutProxy` 的说明 | 代理片没写何时有 | 全部预转：素材加可选的 `proxy`（`pending`、`ready`、`failed`；剪辑服务还没做代理片时不给，网页当作已转好），没转好回 `proxy_not_ready`、转失败回 `proxy_failed`（409） | PRD M6-1；决策 1，#841 实测，12-04 决定 |

## 数据流

- **打开成片页**：外壳按项目状态给出页面状态；生成中读 `useSongStructure` 画空段落块与音乐轴，已完成读 `useTimeline`。项目每 5 秒读一次（骨架已有），状态从生成中变为已完成时 `useWorkAnnouncements` 发一次事件，由 `Announcer` 提示。
- **镜头操作**：组件 → `useEditor`（加锁、带 `baseRevision`）→ `editVideoCutTimeline` / `undoVideoCutTimeline` → 新时间线写进查询缓存 → 播放器从 `changedSlots` 的第一个重放、toast。409 冲突时重新读时间线并清空撤销。
- **助手**：输入 → `useAssistant`（一次一条，30 秒超时）→ 回复存进成片页共享状态里的对话 → M8 组件按 `kind` 渲染；点候选 → `useEditor` 的 `replace`（带 `at`）；拖候选 → 骨架定的拖放数据格式 → 镜头卡读到后调 `useEditor`。
- **导出**：`useExport` → `exportVideoCutFilm` → 项目变为导出中，页面只读；轮询项目拿 `exportProgress`；变为已导出时 `useWorkAnnouncements` 触发下载（骨架已做），失败时按 `exportFailure.at` 提示一次。
- **添加本机文件**（M7-4）：选文件 → 桌面级上传队列（与 #709 的 #780 同一条）→ `addVideoCutProjectAsset` 不带 `fileId` → 等分析完 → `useEditor` 的 `place`；等待的槽记在 `useCutStore.waitingSlots`（骨架已有）。服务端（#880）：视频记成作品 `venus_files` 里 `added_on_cut`、不勾选的一行（不进生成快照与导入清单），sweep 推进它的分析；`place` 时 `editSources` 经作品授权现读它的分析，全部卡片并进来源（决定记录第 36–39 条）。

## 失败路径

| 情况 | 网页 | 服务端 |
|---|---|---|
| 修订号对不上 | 提示“作品在别处改过，已刷新”，重读时间线，撤销清空 | `timeline_conflict` 409，不改 |
| 规则不允许（候选用尽等） | 显示服务端给的原因，按钮回到可点 | `edit_refused` 422 |
| 导出中、生成中收到编辑 | 按钮本来就灰；仍收到时提示导出中 | `project_state` 409 |
| 代理片取不到或还没转好 | 该镜灰块“加载中”，配乐照走；满 10 秒换成“这段画面加载失败”+“重试”；断网时只在顶栏下说一次 | 素材的 `proxy` 不是 `ready`；`getVideoCutProxy` 回 `proxy_not_ready` / `proxy_failed`（409）、404 或 503 |
| 助手 30 秒没回 | 取消请求，回“搜索超时，请再发一次”，解锁 | 服务端照常完成，结果丢弃 |
| 检索服务不可用 | 搜索类回“搜索暂不可用，稍后再试”，问答照常，输入框不禁用 | 200，回复 `kind` 为 `search_unavailable` |
| 导出失败 | toast 带原因与重试；3 次起提示联系我们 | 状态回已完成，记 `exportFailure` |
| 浏览器拦下自动下载 | 页面无从得知；导出完成的 toast 总带“点此下载”，“下载”链接一直在 | — |
| 本机文件上传中断 | 槽不变，提示“素材上传中断，已恢复原镜头” | 没收到资产，不改时间线 |

## 代码架构

网页都在 `web/src/videocut/`，每个功能替换自己的插槽，组件放 `screens/cut/`，文案放 `ui/messages/cut.ts`：

| 插槽 | 组件 | 用到的 hook |
|---|---|---|
| M5-1、M5-3 | `Making.tsx`（三条进度、估时行、失败与重试；开始生成后导入的歌被换掉时挂 `SongReplaced`，读作品的 `song.replaced`，文案见规格 M5） | `useWork`、`useGenerate` |
| M5-2 | `SettingsReadOnly.tsx` | `useWork`、`useCatalog` |
| M6-1 | `Player.tsx` | `usePlayer`（补全） |
| M6-2 | `ShotTrack.tsx`（镜头卡、拍点刻度、播放头拖动） | `useTimeline`、`useSongStructure`、`useCutStore` |
| M6-3 | `PartOverview.tsx`（点块、拖块换序） | `useTimeline`、`useEditor` |
| M6-4 | 已去掉（12-08 会上意见，见规格 M6-4） | — |
| M6-5 | `UndoButton.tsx`（已有，补提示） | `useEditor` |
| M7 | `ThisShot.tsx`（已有，界面上叫“分镜”）、`InPoint.tsx`、`AddFootage.tsx` | `useCandidates`、`useImported`、`useEditor`、`useUpload` |
| M8 | `Assistant.tsx`、`Reply.tsx`、`Rating.tsx` | `useAssistant`（补全）、`useEditor` |
| M9-1、M9-2、M9-3 | `ExportButton.tsx`（下载、导出）、导出中小字的组件、`FeedbackButton.tsx` | `useExport`、`useFeedback` |

服务端在 `internal/videocut/`：时间线、候选池、锚点与黑名单、编辑与撤销放 `app/` 与 `domain/`，按 ADR 0041；助手的工具分发放 `app/` 的单独文件，检索走相册已有的窗口检索；消息与赞踩的两张表放 `db/`（[助手的服务端技术设计](venus-assistant.md)）。

## 考虑过的替代方案

- **助手的句子由服务端写好整句返回**：网页最简单，但 PRD 附录 A 的文案会分成网页、服务端两处，改一句要两边改；服务端回结构化结果也更好测。所以选决策 4。
- **导出中继续用覆盖提示条**：骨架已经做好，改动最小；但 PRD 12-02 版明确去掉横幅，且横幅会遮住播放器下沿。按 PRD 改。
- **预览直接用相册现有的视频播放，不预转**（原决策 1 的默认做法，2026-12-04 被否）：浏览器能播的原片直接播，播不了的走相册的即时转码；不存盘，不占剪辑中心的后台名额。#841 实测达不到 M6-1：4K HEVC 原片在 Edge 上解不了，即时转码开播 1.8–2.8 秒、连播每段黑 0.4–1.4 秒，NAS 同时转两路时每路只剩 0.5 倍速。**只转浏览器播不了的**也被否：两套大疆素材全是 HEVC，照样全要转，而 1080p H.264 原片直接播开播中位数仍要 0.70 秒。
- **预览由服务端实时拼一条低清成片**：网页只播一个文件，但每次改镜头都要重新拼，做不到 1 秒内更新，还占 FFmpeg 槽位。首版二次编辑的粗预览已按网页接放的做法设计，沿用；能否做到“无黑场”要在 Windows 上实测（见风险）。

## 实施顺序

每张子 issue 都挂在成片页的功能 issue 下，行为和测试放在一起；“网页”的子 issue 先在替身上做完，服务端接好一个操作再删替身。

| 顺序 | 子 issue | 依赖 |
|---|---|---|
| 0 | 调研：在实验 NAS 上量代理片的转码耗时与体积，在 Windows 浏览器上量预览的开播时间与切镜黑场（决策 1 的“要先实测”）。#841 已完成，结论是全部预转 | 无 |
| 1 | 契约与替身：上面“接口变更”整表，`VenusFake` 补导出进度、助手回复形态、赞踩 | #719 合入 |
| 2 | 骨架调整：检查器两个页签、导出中只在顶栏、排队中与下载不走提示条、导出失败每次给重试、去掉 M8-3 入口、处理中头行、对话放进共享状态、拖放数据格式、`usePlayer` 去掉 `playhead` 返回值、窗口下限改为 900（`screens/layout.module.css`：现在 897 档里的顶栏收紧与镜头卡变窄并进 1021 档，按 PRD M6-6 补上隐藏总时长、比例标签和全屏；“请放大窗口”从 717 档改到 897 档。三个页面都受影响；`venus.md` 按规格不一致表第 10 条改，900–1023 宽的顶栏压缩与镜头轨横向滚动留下）（骨架负责人审） | 无 |
| 3 | 网页 M5：生成中态、设置只读、失败与重试，导入的歌被换掉时的 `SongReplaced` 提示 | 1；`song.replaced` 随 #719 合入；在替身上先做完，接真接口等 #852（失败落库与 `POST /retry`） |
| 4 | 网页 M6-1、M6-2、M6-4：播放器、镜头轨、音乐轴 | 1 |
| 5 | 网页 M6-3、M6-5、M7-2、M7-3：换序、撤销、入点、删除，M7-1 按 12-02 版补差 | 1、2、4 |
| 6 | 网页 M7-4：添加素材到轨道 | 2、5；本机上传依赖 #780 |
| 7 | 网页 M8：对话流、搜索与放入、问答、判定提示、赞踩 | 1、2；拖到镜头卡依赖 4 |
| 8 | 网页 M9：导出、下载、导出失败、反馈 | 1、2；反馈依赖 #774 |
| 9a | 服务端：生成产出的时间线落库与读时间线（`getVideoCutTimeline`） | #852 的 G1–G4（[生成与编排技术设计](venus-generate.md)，时间线表由它建） |
| 9b | 服务端：候选、编辑与撤销、锚点与黑名单；生成完成时算段落名与{标签}（`tag`） | 9a、D5 |
| 10a | 外部依赖，不归成片页：上传阶段把素材转成代理片（预处理，含 FFmpeg Worker 加“转成文件存下来”的操作）；负责人待定，由审核人与总负责人定（决策 1）。做法见[代理片技术设计](venus-preview-proxy.md) | 0 |
| 10 | 服务端：读代理片（素材的 `proxy` 状态，没转好回 409）、帧、生成进度与失败原因 | 0、10a |
| 11a | 主干 PR（公共代码，目标 `main`）：FFmpeg Worker 按比例出横竖屏、居中裁切、放慢不设上限（决策 6） | 无；合入 `main` 后同步进 `videocut-center` |
| 11 | 服务端：导出渲染与下载，含 `render.go`、`domain/timeline.go` 按比例校验、按比例判断方向不符（`Narrow`、`Blurred`）与去掉放慢上限 | 9a、11a；不依赖 9b，读到时间线就能出片 |
| 12 | 服务端：助手（Hermes 调 DeepSeek 归类、搜索、问答、存档与赞踩、导出、记每一轮的时间点；复用成员的规划进程，不接 Phoenix，12-07 定），分 12a–12f，见[助手的服务端技术设计](venus-assistant.md#拆分与顺序) | 12a 无；12b 要 9a；12c 要 9b 与 12d；12e 要 12a；公共代码合进 `videocut-center` 前须由维护者在 [#887](https://github.com/zhongwater123/A-NAS/issues/887) 书面同意 |
| 13 | 整体验收：三套评测素材按 PRD M5–M9 验收表，写进验收手册 | 3–12 |

前后端都是一个人做，所以按“先打通导出、再补编辑”排：先做 0、1、2、11a（11a 要等 `main` 的评审，最早提；第 8 步依赖第 1、2 步），然后导出这条线（9a 与 11a 并行 → 11 → 8），先打通“能下载 MP4”（12-01 周会的要求）；再做 3–7 与 9b、10a、10、12。导出线还等 #852 出时间线（见风险）。

## 风险

- **编排还没做**：第 9a 步要有东西生成 Venus 的时间线（按歌切段落与卡位、选片、每个卡位的候选）。2026-12-04 建树把 [#852](https://github.com/zhongwater123/A-NAS/issues/852) 交给陈信，提交并进本 PR，做法见[生成与编排技术设计](venus-generate.md)。应对：先做它的 G1–G4，不带候选也能出时间线、接上导出；成片页的生成中态、失败与重试（第 3 步）接真接口也等它。
- **一个人做不完**：前后端 17 张子 issue 都由陈信做，离 12-12 上线 10 天。应对：导出线（9a 与 11a 并行 → 11 → 8）不等编辑模型，先打通能下载 MP4；12-06 设检查点，导出线届时没在真数据上跑通就按规格“已定”的砍单先砍（总负责人 liangjianshu 定）；进度落后时在 #836 及早说明。
- **FFmpeg Worker 的主干 PR 等审核**：竖屏、居中裁切、放慢都卡在它上面，它要经 `main` 的评审。应对：第 11a 步尽早单独提；审核期间按分支规则可先用指向同一提交的副本分支合进 `videocut-center`。
- **预转代理片的时间**：#841 推算每套素材在 NAS 上用 CPU 全部转完要 19–25 分钟（代理片 0.5–1.3 GB），30 分钟素材约 24 分钟，还会和分析抢 CPU，占掉“上传完到成片可看 ≤30 分钟”的大半，并和导出抢剪辑中心唯一的后台名额。12-07 定：这条指标不包括代理片；每段上传完就开始转，成片页来要的插队先转；这一版只用 CPU，核显转码等部署到实验 NAS 后再做（[决定](../decisions/2026-12-02-venus-cut-page.md#代理片转码92812-07)，[规格](../specs/venus-preview-proxy.md)）。
- **预览的流畅度**：#841 只在一台 Windows 电脑（AMD 核显）的 Edge 上、NAS 空闲时测了代理片，连播只测了 2.5 秒一段；导出占着名额时、更短的镜头、其他显卡没测。应对：第 13 步整体验收时在真实条件下再量。
- **意图判定的准确率与速度**：PRD 要求类别判对 ≥ 90%、P90 ≤ 3 秒。全交给模型后要靠评测集和基线守准确率；走 Hermes 加 DeepSeek 多半慢于 3 秒，要预热或请产品放宽（复用规划进程后提示词裁不短）；没有 Hermes 助手就完全用不了（[助手的服务端技术设计](venus-assistant.md#风险)）。
- **骨架改动和别人的分支冲突**：检查器页签、顶栏都在 `CutPage.tsx`，#719 也改了它。应对：骨架调整单独一个小 PR，先于各功能合入。
- **与 #719 的契约冲突**：失败原因与设置都在同一份 yaml。应对：等 #719 合入再改，生成文件重新 `make api`，不手工解冲突。

## 关联

- [候选排序](../../internal/videocut/domain/venuscandidates.go)、[时间线操作](../../internal/videocut/domain/venusedit.go)、[编辑与授权校验](../../internal/videocut/app/venusedit.go)、[历史兼容测试](../../internal/videocut/app/venushistory_internal_test.go)

- 规格：[Venus 成片页](../specs/venus-cut.md)、[Venus](../specs/venus.md)
- 架构：[剪辑中心技术设计](videocut-center.md)（网页结构、资源分级、粗预览）
- ADR：[0041](../adr/0041-edit-venus-films-on-one-timeline-per-project.md)
- 分支规则：[剪辑中心分支与公共代码](../development/videocut-center-branch.md)
- Issue：[#689](https://github.com/zhongwater123/A-NAS/issues/689)、[#690](https://github.com/zhongwater123/A-NAS/issues/690)、[#699](https://github.com/zhongwater123/A-NAS/issues/699)、[#709](https://github.com/zhongwater123/A-NAS/issues/709)、[#774](https://github.com/zhongwater123/A-NAS/issues/774)、[#780](https://github.com/zhongwater123/A-NAS/issues/780)
- 代码：[`web/src/videocut/`](../../web/src/videocut/)、[`internal/videocut/`](../../internal/videocut/)、[`api/paths/videocut.yaml`](../../api/paths/videocut.yaml)

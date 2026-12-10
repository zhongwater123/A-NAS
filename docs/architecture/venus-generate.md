# Venus 生成与编排的技术设计

状态：draft
更新时间：2026-12-05

行为见 [Venus 规格](../specs/venus.md)（作品状态机、编辑模型、分析、排队）与 PRD 3.1 编排规则。本文写 [#852](https://github.com/zhongwater123/A-NAS/issues/852) 怎么做：开始生成之后，从素材交齐到成片页拿到时间线这一段，以及围绕它的状态推进、失败与重试。用户定下的做法见[决定记录](../decisions/2026-12-04-venus-generate.md)。成片页怎样读和改时间线见[成片页技术设计](venus-cut.md)，这里不重复。

**这一轮的范围**（建树 12-04）：离 12-06 检查点两天，这一轮只做 **G1–G4 加 J1、J2**，接上导出线（子票见[实施顺序](#实施顺序)）。G5（候选）、G6（段落名与{标签}）、G7（示例作品）、G8（估时）以及 J4、J5 往后放；本文照样写它们的做法，标明“这一轮不做”。不按时完成时在 #852 说明进度。

## 现状与前提

基线：`origin/feat/venus-cut` 的 `c951167a`（2026-12-04，已含 #719 与 #842 的契约）。

**已经有的**
- 作品状态机、排队与让位：素材交齐时转生成中或排队中（`app/venusassets.go` 的 `arrived`），生成中的作品被删时排队最久的接上（`db/venus.go` 的 `StartQueuedVenus`）。
- 规划授权：`POST /generate`、`/resume`、`/retry` 在 `protocol.PlanningRoutes` 里，anas-api 转发前登记。
- 歌：内置曲库（`app/venussongs.go`，`catalog.json` 带每首的结构）、导入歌的分析，成片区间（类型 `domain.VenusSpan`，由 `domain.VenusFilmSpan` 算出：主歌起，到紧接的副歌止，切在重拍上）。开始生成后导入的歌被判不可用时，服务端在分析结束的 `finish` 里把作品设置快照里的歌换回导入前那首（`app/venussongs.go`，#719）。
- 风格：`domain.VenusPlanning` 把风格换成规划的 `ask` 与 `chronological`。
- 首版的持久任务（[剪辑中心技术设计 · 持久任务](videocut-center.md#持久任务)）：`jobs`、`steps` 两张表，每步结果先落库，按 `input_key` 复用，可重试故障自动重试，等待不计次，可取消；规划经成员的 VNAS（[规划会话](videocut-planning-session.md)）。首版的“重试”是给停下等成员的任务用的，Venus 用不上，见下面“缺的”。
- 契约（#842）：`VideoCutFailure`（步骤、原因、重试次数不设上限）、`VideoCutProgress.percent`（编排开始前不给）、`getVideoCutSongStructure`、`VideoCutTimeline`、`retryVideoCutProject`。

**缺的**
- 作品转成生成中以后，没有代码建任务，作品会一直停在生成中。
- `jobs.project_id` 的外键指向首版的 `projects`，挂不上 `venus_projects` 的作品。
- 首版的“歌曲”步骤读首版的 `songs` 表、按 90 秒的目标自己选段，读不到 Venus 的曲库，选段也不是 `VenusFilmSpan`。
- 首版任务遇到要成员处理的事就停在 `needs_input`（`app/jobs.go` 的 `Need*`：素材缺失、分析失败、没有可用素材、歌不可用、VNAS 交回未知、规划不合格或出错、空间不足，以及 `steps.go` 的超长、缺模型），素材进回收站时无限期 `waiting`（`steps.go` 的 `checkAssets`，每步开始前跑，运行中每 10 分钟再跑一次，`runner.go`）。PRD 1.1“全程不靠人工介入”，3.3 的状态表也没有“等成员”这一态。
- 首版的重试接不上 Venus：`Retry` 只接几种 `needs_input`，`RetryAnalysis` 只接 `needs_input(analysis_failed)`，失败（`failed`）的任务只有 `Replan` 拉得回来、只认规划失败，还要查首版的 `songs` 表（`app/jobs.go`）；可重试故障用完 3 次直接 `failed`，没有入口再拉回来（`runner.go`）。
- 首版任务靠最后的 `save` 步骤标成 `done`（`steps.go`）；`settleJob` 在 `runSteps` 正常返回时什么也不写（`runner.go`）。Venus 没有 `save`，照搬的话任务会停在 `running`。
- 首版模板 `plan-v2.md` 一轮出两个方案，规则写“从节拍开头取”“高潮段一个画面尽量一个镜头”；首版 `fill` 一个槽可以拼几段、从关键帧前三分之一处取、只有结尾能放慢且最多 2.5 倍、高潮段合并卡位。都与 PRD 3.1 不同（见核心决策 3、4）。
- 失败不落库，`POST /retry` 与 `GET /song` 回答 501，时间线不落库。

**不再需要的**：#852 评论里的“服务端给出能不能换歌”“编排之前要有明确字段”“记下歌是换上来的”。PRD v0.5 之后，开始生成后成员不能再换歌，导入的歌不可用时服务端自动换回导入前选的那首并带 `song.replaced`（[开始页与准备页技术设计](venus-start-prepare.md)），#719 已实现。

## 核心决策

### 1. 编排是持久任务的一种

新加任务种类 `venus`，步骤表在 `steps()` 一处定义：

| 步骤 | 做什么 | 来自 |
|---|---|---|
| `analysis` | 等相册分析完；分析失败、被删、进回收站的段跳过并计数 | 首版，改：Venus 不停下等成员（见下面的原因表） |
| `catalog` | 可用卡片的目录（废片不进） | 首版，不改 |
| `venus-song` | 歌的结构、成片区间、段落与卡位 | 新写，决策 2 |
| `pick` | 规划第一步：大纲 | 首版，换模板（决策 3） |
| `shots` | 规划第二步：每个画面的节拍 | 首版，换模板 |
| `arrange` | 填卡位、算候选、结构自检、写时间线并收尾 | 新写，决策 4、5 |

只出一个方案（`plans = 1`），没有渲染与存回：导出另走成片页的导出任务。

**挂到 Venus 作品上**：迁移重建 `jobs`：
- 加 `venus_project_id TEXT REFERENCES venus_projects(id) ON DELETE CASCADE`，`project_id` 改为可空，`CHECK` 两者恰有一个；
- `kind` 的 `CHECK (kind IN ('generate','edit','recut'))`（`db/schema.go`）放开 `venus`；
- 领取任务（`db/jobs.go` 的领取查询）现在把 `project_id` 当非空字符串读，改成按可空读，Venus 任务带回 `venus_project_id`；
- `JobGrant` 按两者之一取 `grant_id`；`SaveReplay` 只给首版的存回用，Venus 没有存回，保持 `JOIN projects` 不变，在代码注释里写明；`Notices` 的 `INNER JOIN projects` 会把 Venus 任务排除在首版通知之外，这是要的，不改。

**Venus 任务不经 `/jobs` 暴露**（代码评审第 1 轮 S2）：首版的通用任务接口（读任务、取消、重试、重新规划、去掉素材）遇到 `venus` 种类一律回找不到（`db/jobs.go` 的 `Job`、`RequestCancel`、`Requeue` 排除它）。Venus 任务只经作品看到、删除与重试，免得有人凭任务 id 取消它，作品停在生成中、换个新任务从头再来。

迁移带 `Down`：删掉 `venus` 任务及其步骤、轮次与规划，再还原表结构。未选：给每个 Venus 作品在 `projects` 里造一行，首版的列表会冒出这些行，删除也要两边同步。

**什么时候建任务**：凡是把作品写成 `generating` 的地方，在同一个事务里经同一个函数建任务（`app/venusjob.go` 的 `venusJobFor`，本方案的代码）。作品转成生成中，除重试外有两条路（重试见下面最后一条与决策 6）：

- **素材交齐**（`arrived`，`app/venusassets.go`）：没有别的作品在生成时直接转生成中，`arrived` 所在的事务里调 `venusJobFor`。**注意先后**：`arrived` 只在内存里改 `project.row.State`，最后交上来的那一段的 `asset_id`（以及 J1 的 `object_id`）要等它返回后由 `keepVenus` 才写进库（`AddVenusAsset`；`ResumeVenus` 经 `changeVenus` 同样最后才 `keepVenus`）。所以 `venusJobFor` 放在 `keepVenus` 写库之后、同一个事务里调，不放进 `arrived` 函数里；否则从 `venus_files` 读快照会漏掉触发生成的那一段，每个作品少一段、也不报错。（另一种写法是用内存里的 project 建快照，效果相同；选在 `keepVenus` 之后，让快照与别处一样从库里读。）G1 的测试断言快照里有全部勾选的段，包括最后交上来的那一段。
- **让位**（`StartQueuedVenus`，`db/venus.go`）：现在它只是一条把排队最久的作品改成 `generating` 的 SQL，不说启动了哪个。改成返回被启动的作品 id（没有就是空），并加一个本方案的包装 `startQueuedVenus(ctx, tx)`（`app/venusjob.go`）：调 `tx.StartQueuedVenus`，拿到 id 就在同一个事务里调 `venusJobFor`。所有让位的地方都改调这个包装，不再直接调 `tx.StartQueuedVenus`：
  - 现有的三处：删作品（`app/venus.go` 的 `DeleteVenusProject`）、删账号（`app/projects.go` 的 `RemoveAccount`）、每次清扫（`app/venus.go` 的 `SweepVenus`）；
  - 本方案新加的两处：完成（`arrange` 收尾，见下面“收尾”）、失败（任务转 `failed` 时，见下面“收尾”）。
  - 重试时作品回生成中（决策 6）也经 `venusJobFor`；回排队中的，等轮到时由上面的包装建。

作品已经有任务（失败后重试）时不另建，`venusJobFor` 把那个任务改回 `queued`（`attempts` 清零、开新的规划 epoch，决策 6），已完成的步骤得以复用。这一轮作品的素材从上传中起是快照、不会变（J5 不做），所以失败的任务一律复用；素材能变以后（J5）要加“快照对不上就删掉旧任务重建”，随 J5 另做（见 [J5](#j5-素材不足时回准备页再勾选p1-照-prd)）。

**补建漏掉的任务**：上面都在同一个事务里，正常不会有“生成中却没有任务”。仍可能漏的是：本方案上线前就已经停在生成中的作品（实验 NAS、预览），和 J1 加列前已上传、`object_id` 为空的作品（见 [J1](#j1-venus_files-加-object_id)）。所以清扫（`sweepVenusEvery`，每 30 秒）在让位之后再查一遍：生成中、却没有未结束（`queued`、`running`、`waiting`）任务的作品，经 `venusJobFor` 补建，不只在启动时查。现在 `sweepVenusEvery`（`app/venus.go`）要等第一个 30 秒才跑，`app/store.go` 只是把它启动起来；本方案让 `sweepVenusEvery` 进循环前先跑一次 `SweepVenus`，服务一启动就补建，不用等 30 秒。

**排队顺序用 `queued_at`**：现在 `StartQueuedVenus` 按 `ORDER BY updated_at, id` 取排队最久的，开始页列表也按 `updated_at` 排（`db/venus.go` 的 `VenusProjects`）。本方案新加的系统写入只要顺手改了 `updated_at`，队列和列表都会乱。所以：

- `venus_projects` 加 `queued_at`，作品转排队中时写。写成 `queued` 的地方有两处，都写：`arrived`（素材交齐时有别的作品在生成；`ResumeVenus` 也经它），和重试时有别的作品在生成（决策 6）；离开排队中不清，只在排队中时读。`StartQueuedVenus` 改按 `ORDER BY queued_at, id`。迁移给已经在排队中的作品填 `queued_at = updated_at`，保持现在的先后。
- **下面这些系统写入不改 `updated_at`**：契约 `updatedAt` 是“成员最后一次改动”，服务端自己推进的不算（`api/components/videocut.yaml` 的 `VideoCutProjectSummary.updatedAt`）。都用只写这几列的 `UPDATE`，不经 `changeVenus`（它会把 `updated_at` 设成现在）：
  - 每 30 秒写估时（`estimate_*`，决策 7）；
  - `arrange` 写 `filled_slots`（决策 7）；
  - 写失败（`failure_*` 与转失败）、完成（转已完成、写时间线）；
  - 让位（`StartQueuedVenus` 转生成中）、写 `queued_at`；
  - 换歌（#719 已经不改，`app/venussongs.go`）；
  - 清扫推进分析状态（J2）、补齐旧数据的 `object_id`、标跳过与写 `backfill_failing_since`（J1“旧数据”）。
- **重试**：`POST /retry` 是成员点的，契约 `updatedAt` 的说明把“a retry”算作成员的改动，所以重试的那个请求照契约改 `updated_at`（卡片排到列表前面）；之后由服务端推进的写入照上面不改（用户 12-05 定，待建树确认：他审核时把重试列进了不改 `updated_at` 的系统写入；他不同意就连契约说明一起改）。排队按 `queued_at`，不受重试改 `updated_at` 的影响。
- 测试：上面每种系统写入各断言一次 `updated_at` 不变；两个作品先后排队，中间给先排的那个写估时、写 `filled_slots`、换歌，断言轮到的仍是先排的。

任务快照取作品的比例、成片长度、风格与勾选的、已交给作品的资产（含 `object_id`，见 [J1](#j1-venus_files-加-object_id)）。**歌不进任务快照**：开始生成后歌还可能被服务端换掉，`venus-song` 每次读作品当前的歌（决策 2）。

**删除作品**：先按首版的取消停掉任务，再删作品，任务与步骤随外键级联删除。

**不停下等成员**：`venus` 种类的任务不进 `needs_input`，也不无限期 `waiting`。各步骤与 `checkAssets` 按种类分支，首版种类照旧：

| 首版遇到时 | 首版 | Venus |
|---|---|---|
| 单段分析失败（`analysis_failed`）、超长（`video_too_long`） | 停下等成员 | 请相册以 `retry=true` 再分析一次，仍失败就跳过、计数 |
| 素材在相册被删（`asset_missing`）、进回收站（`WaitTrashed`） | 停下等成员 / 一直等 | 跳过、计数；`checkAssets` 每步开始前和运行中每 10 分钟的检查也这样处理，见[失败路径](#失败路径) |
| 目录为空、可用片段不够（`no_usable_footage`） | 停下等成员 | 失败 `too_few_assets` |
| 缺本地模型（`model_unavailable`）、空间不足（`storage_full`） | 停下等成员 | 失败 `service_down` |
| 规划交回未知或不合格（`vnas_unknown`、`plan_invalid`、`plan_error`） | 停下等成员 | 按一轮没交回计，自动重来；3 轮后失败 `planning_failed` |
| 歌不可用（`music_invalid`） | 停下等成员 | 见决策 2 |
| 等 VNAS：没有规划授权（`DetailVNASOff`）、授权过期、10 分钟没人接手、连不上（按 2、4、8 分钟退避，最多隔 15 分钟） | 一直等（`WaitVNAS`，不计次，没有上限） | 照样等，但累计满 15 分钟就失败 `service_down`（决定记录 U1） |

**等 VNAS 的时限**（U1）：代码认不出“VNAS 没开”，没授权、过期、没人接、连不上都只是 `WaitVNAS`（`app/planning.go`）。所以 `venus` 种类按累计时间算：任务每次结束一段 `WaitVNAS` 等待（`settleJob` 写下一次等待、或规划轮次开始时），把这段的时长加进 `jobs.vnas_waited`；累计满 15 分钟，任务失败、作品失败 `generate`、`service_down`。累计而不是连续：VNAS 时好时坏也不会无限拖下去。计时口径（只算真正在等的时间，用户 12-05 定，代码评审第 2 轮 N2）：任务停下等 VNAS 时开始计（`vnas_since`），下一次领到任务开始运行时收掉这一段，所以运行步骤的耗时不算；规划轮次进行中（`DetailPlanning`）不算等 VNAS；服务启动时把还开着的等待挪到启动时刻，关机、重启的时间不算。等相册的累计（`photos_*`，见失败路径）同一个口径。15 分钟是默认规则，写在[成片页规格](../specs/venus-cut.md) M5-3；放得进 PRD 3.0 的 30 分钟预算。重试时 `vnas_waited` 清零。

跳过的段在 `venus_files` 上标 `analysis = 'skipped'`，读作品时现有的计数（`db/venus.go`）就会算进去，不另加列。

**收尾**：Venus 没有 `save`，由 `arrange` 最后的一个短事务写时间线、把任务标成 `done`、作品转已完成、经 `startQueuedVenus` 让位并给轮到的作品建任务；相册请求都在这个事务之前做完（决策 4“`arrange` 的事务”）。`settleJob` 正常返回时的 `releaseSong` 是首版的，Venus 种类跳过。任务转 `failed` 的地方（`settleJob` 的可重试故障用完、`StepFailed`）对 `venus` 种类在同一个事务里把作品写成失败、记下原因，再经 `startQueuedVenus` 让位并给轮到的作品建任务。

**任务结局翻译成作品状态**：

| 任务 | 作品 | `failure` |
|---|---|---|
| `queued`、`running`、`waiting` | 生成中 | — |
| `done`（`arrange` 写完时间线） | 已完成 | — |
| 规划 3 轮没有交回，含交回未知或不合格（`plan_failed`） | 失败 | `generate`，`planning_failed` |
| 可重试故障用完（Worker 退出、超时等） | 失败 | `generate`，`busy` |
| 等 VNAS（没授权、没人接、连不上）累计 15 分钟 | 失败 | `generate`，`service_down` |
| 相册连不上累计 15 分钟（用户 12-05 定） | 失败 | `generate`，`service_down` |
| 旧数据补 `object_id` 时相册查不通满 15 分钟（J1） | 失败 | `generate`，`service_down` |
| 缺本地模型、空间不足 | 失败 | `generate`，`service_down` |
| 歌仍不可用（导入的歌不可用且曲库也没有可换的歌，或内置歌已被移出曲库） | 失败 | `generate`，`service_down` |
| 素材不足（PRD 3.1 第三档）、目录为空 | 失败 | `generate`，`too_few_assets` |
| 勾选的段全部分析失败 | 失败 | `analysis`，`corrupt_file` |
| `arrange` 的结构自检不通过（决策 4） | 失败 | `generate`，`busy` |

- 作品进入失败或已完成时让位：调 `startQueuedVenus`，轮到的作品在同一个事务里建好任务。
- 失败原因与重试次数存在 `venus_projects`（新加 `failure_step`、`failure_reason`、`failure_retries`），读作品时给出。
- 分析：Venus 按规格“单段失败自动重试，仍失败就跳过”。被删或进回收站的段同样跳过、计数，不像首版那样暂停等恢复；剩下的不够时按素材不足失败（[决定记录](../decisions/2026-12-04-venus-generate.md)第 10 项）。跳过的段留在任务快照里、标成跳过，重试时还能找回来（决策 6）。
- 测试：上表每一行各一个，断言作品的状态与 `failure`，以及任务没有进 `needs_input`。另加：失败后重试，断言复用同一个任务；让位的五处（删作品、删账号、清扫、完成、失败）各一个，断言轮到的作品转生成中的同一个事务里有了 `queued` 的任务；清扫补建：造一个生成中却没有任务的作品，跑一次清扫，断言有了任务。

**进度与估时**：见决策 7。

### 2. Venus 的歌这一步在 Go 里写

- **读哪首歌**：每次跑这一步都读作品**当前**设置里的歌，不读任务快照：开始生成后导入的歌被判不可用时，#719 会把作品设置里的歌换回导入前那首（`app/venussongs.go`，由 `app/analysis.go` 的 `finish` 触发）。歌的 id 与分析版本放进这一步的 `input_key`，歌换了就重跑，后面的规划随之重跑。
- **等歌分析完**：导入的歌还在分析中时，这一步 `stepWait`（不计次），PRD 3.4“生成等这首歌分析完再开始编排”（[Venus 规格“排队”](../specs/venus.md#排队)）。
- 取结构：内置歌读曲库里的结构，导入歌读它的分析结果；用 `domain.VenusFilmSpan` 定起止。主歌加副歌达到 150 秒（剪辑 Worker 的整片上限 `domain.MaxVenusFilmFrames` 少一帧，下同）时，终点截到上限内最后一条重拍；准备页显示的成片长度同样按截过的算（[决定记录](../decisions/2026-12-04-venus-generate.md#建树-12-06-的决定)，#899 评审）。
- 切段落与卡位：区间内的每个 allin1 段落是一个段落，段落边界挪到最近的重拍上（首版 `music.py` 的 `sections` 同样这样做）；副歌每 1 小节一个卡位，其余每 2 小节一个，从段落开头数第 2、4…条小节线，最后一段从结尾往回数，最后一个镜头完整（同首版 `algo/music.py` 的 `parts`）。和首版不同的是**卡位首尾相接、正好铺满成片区间**：首版遇到在区间里不到 1 秒的段落就丢掉、不到 0.5 秒的卡位也丢掉，时间线上会留空洞，PRD 3.0 的结构硬约束是“时长 = 卡位、总时长 = 主歌 + 副歌”。所以不到 1 秒的段落并进前一段（第一段并进后一段），不到 0.5 秒的卡位并进相邻的卡位，不丢。卡位达到 12 秒（Worker 一段的上限少一帧：慢歌的两小节，或 allin1 在安静处没检出小节线）时，在离中点最近的小节线切开，没有小节线按拍，连拍都没有按中点，直到都不超过；否则导出永远渲染失败（#899 评审）。两条阈值都少一帧，因为卡位两端取整到帧时各可能多出半帧：正好 12.00 秒的卡位可能变成 361 帧，所以 40 BPM 的两小节也会切开。超过上限的时间线由下面的结构自检兜底。
- **段落类型**：契约 `VideoCutPart.section` 只有 `intro`、`verse`、`chorus`、`outro`。allin1 另有 `bridge`、`inst`、`solo`、`break`，首版还会把一段改名成 `build`；映射为：`intro`、`start` → `intro`；`chorus` → `chorus`；`outro`、`end` → `outro`；其余（`verse`、`bridge`、`inst`、`solo`、`break`、`build`）→ `verse`。卡位的疏密按映射后的类型。成片区间从主歌起、到副歌止，多数歌只会出现 `verse` 与 `chorus`。
- `GET /projects/{id}/song`（`getVideoCutSongStructure`）用同一个函数，生成中态据此画空段落块；`beats` 从同一份结构取。`energy` 这一轮不给（契约允许缺省，曲库没有响度数据），之后补。
- 规划读到的音乐数据形状照首版（各段的起止、强度、卡位），Go 与 Python 两边的测试读同一份样例（`internal/videocut/domain/testdata/`）。
- **内置歌在开始生成后被移出曲库**（比如系统更新换了曲库）：**这次不换歌**（建树 12-04，[J4](#j4-内置歌在开始生成后被移出曲库)）。作品读出时按曲库核对、把这种歌标 `unusable`（[开始页与准备页技术设计](venus-start-prepare.md)第 91 行），`venus-song` 读到它就按下一条“歌仍不可用”失败 `service_down`；重试时歌还是不在曲库，会再失败，成员只能新建作品，这次接受。`replaced` 不加 `from`，`SongReplaced` 只有导入歌一种。自动换成曲库默认歌（原先的 A 方案）12-08 之后另开 issue 做。
- **歌仍不可用**：导入的歌不可用而曲库也没有可换的歌时（曲库没装或不合格，开始页决定第 22 条的“留给编排”），或所选的内置歌已被移出曲库（上一条），任务失败，原因 `service_down`。

### 3. Venus 的规划模板

- 新加 `ai/anas_videocut/prompts/plan-v4.md`，照 `plan-v2.md` 的规则、只出一版（`plan-v3.md` 是重剪的模板，不照它）。任务种类 `venus` 用它：`app/planning.go` 的 `templateOf` 按种类给 `plan-v4`，`app/briefs.go` 的模板校验认它。规划发起方按领取回答里的模板名加载，只认 `plan-v[0-9]+`（`ai/assistant/videocut-planner.py` 的 `TEMPLATE`），所以不叫 `venus-v1`，正则不改。规则只在模板里（[`internal/videocut/AGENTS.md`](../../internal/videocut/AGENTS.md)）。
- 与 `plan-v2.md` 不同的规则：一个卡位放一个片段；片段从中间取；每个画面列出的节拍不少于它分到的卡位数，再多列两个备用；高潮段不合并卡位。星标素材不在规划里标出（用户 12-07 定，原先标“必须用”）：星标的段由编排放进成片，见下面“星标”。
- 第二步的卡位分配（`algo/music.py` 的 `slotted`）加一个不合并的开关，Venus 打开，首版不变，第八版黄金比对不受影响。
- **简报请求怎样标明 Venus**（用户 12-05 选 A）：`internal/videocutcompute` 的 `PlanBriefRequest` 加一个可省略的字段 `venus`（布尔）。带 `venus` 的请求按 `plan-v4` 出简报、`slotted` 不合并、每个画面的节拍下限是镜头数加 2；首版的请求不带这个字段，Worker 收到的内容与之前完全相同。原先还有 `starred`（星标素材的卡片 id，用来标“必须用”），12-07 随“必须用”一起删掉；已收下的规划照用，Venus 规划的版本（`venus-plan/v1`）不升。没选的 B：把这项放进 Go 传给 Python 的 `music` 里，不改那个包，但语义不对。两边的测试读 `internal/videocut/domain/testdata/venus-plan-brief.json`，带与不带这个字段各测一次。这个包主要由 Mr-Trizzy 写，PR 说明里单列。
- 风格仍经 `VenusPlanning` 进 `ask` 与 `chronological`。
- 质量：三套评测素材各出一条，人工对比（提示词改了，不在黄金比对之内）；验收数字见[验收](#验收)。

### 4. 填卡位在 Go 里写，生成与编辑共用

PRD 3.1 的模型和首版 `fill` 不同，不是改参数能对上的：

| | 首版 `fill` | Venus（PRD 3.1） |
|---|---|---|
| 一个卡位 | 片段不够长就接下一段，可能拼几段 | 只放一个片段 |
| 取段 | 关键帧放在镜头三分之一处 | 以片段中间为中心，前后各取卡位的一半，一边不够另一边补 |
| 不够长 | 只有最后一个镜头放慢，最多 2.5 倍 | 放慢填满，不设下限 |
| 高潮段 | 同一画面相连的卡位并成一个镜头 | 不合并 |
| 遮挡 | 取帧判断镜头边上有没有东西挡着 | 不要求 |

所以在 `internal/videocut/domain/` 写 Venus 的填卡位（纯函数），生成的 `arrange` 步骤与成片页的替换、删除补位、换序重灌都调它：编辑要在 1 秒内回答，留在 Go 里不用排计算 Worker（单实例，和相册分析共用），两份实现也不会对不上。

- **片段**：卡片里的一个节拍，起止照 `algo/cards.py` 的 `beat_spans`（到下一个关键帧为止；第一个节拍从卡片开头算起，不是从它的关键帧）；中心是起止的中间。**取段以整段原片为边界**（[决定记录](../decisions/2026-12-04-venus-generate.md)第 8 项，照 PRD）：以中心为中心前后各取卡位的一半，片段或卡片比卡位短时向前后多取原片的画面，碰到原片开头或结尾时另一边补；只有整段原片比卡位还短才放慢填满。依据：PRD 3.1 第 160 行的“总长”指整段原片；M7-2（第 426 行）写“源素材 = 原片整段文件，滑窗可在整个原片内拖，分析切出的片段只用于规划和候选”，原型 M7-2 也显示整段“源素材 0:14”。生成、候选与成片页的替换、拖动入点用同一条边界。[Venus 规格](../specs/venus.md)的“取段规则”还是旧写法（最慢 0.5 倍、入点按优先级），[成片页规格](../specs/venus-cut.md#与现有文档契约骨架不一致的地方)第 2 行已记下，按 PRD 改。
- **从首版搬过来的**：挑片段的先后（`order_of`：第二步列的节拍 → 同一张卡片的其他节拍 → 大纲给这个画面的其他卡片 → 拍摄时间相邻、画面最像的卡片）；同一原片最多连续 3 个镜头（`breaks_run`）；一个画面的几个镜头按拍摄先后排（`in_shooting_order`）。排序后同一原片仍连续超过 3 个时，把后面第一个别的原片的镜头挪到前面，同一原片内部仍按先后（`breakRuns`，#837 评审，Codex P2）。
- **PRD 3.1 的选片规则**：同一片段在片中只出现一次；相邻镜头尽量不同原片（偏好）；方向与成片比例不符的排后、居中裁切（`fitted`）；废片不进（目录已排除）；星标素材一定进片，规则见下。
- **星标**（P3，以用户为准）：
  - 星标的段被判成废片、但能解码的，照样放进去：目录对星标的段不排除废片卡片。**照 PRD M3-3**：“星标的段生成时一定保留”（第 335、344 行），验收是“星标 5 段 → 生成后 5 段都在成片里”；3.1 第 164 行的“废片不入片”管的是没有星标的段。
  - 星标的段分析失败、被删、解不了码的，跳过，计入 `venus_projects.starred_left_out`；完成时成片页提示一次“N段星标素材无法使用”。契约 `VideoCutProgress` 加 `starredLeftOut`（整数），和 `fewAssets` 一起随 G4 改。
  - **这一轮代码的简化**（G4，作者自定，可改）：取这段素材里最长的节拍（还没按画质分取），换掉拍摄时间离它最近、不是星标的那个镜头（不先找最近的画面再换它最后一个镜头）。下面原先的写法留给之后补。
  - **规划没放进去时换掉哪个镜头**（作者自定，可改）：取这段素材里画质分最高的节拍（卡片都是废片时也照样取）；在大纲的画面里找拍摄时间离这段素材最近的画面（比画面里各卡片的拍摄时间，一样近取排在前面的画面），换掉这个画面里排得最后、不是星标的镜头；这个画面的镜头都是星标时，找下一个最近的画面。换上的镜头照取段规则取段。所有卡位都已是星标、放不下时，多出的星标段也计入 `starred_left_out`。
- **素材不足**（PRD 3.1）：可用片段总时长不到成片时长的一半或为 0，任务失败 `too_few_assets`。这只看目录、片段、原片时长和歌，在歌分析完、问 VNAS 规划之前就判（`domain.VenusEnough`，挑段步骤的 key 里），不再等一轮规划（#952 a，原来要约 45 秒）；编排时照样再判一次兜底；可用片段数少于卡位数的一半，照常生成，完成时在作品上标“素材较少”（契约要加的字段见下）；卡位多于片段时允许同一原片的不同时刻：按实际播放区间避让已用画面，优先取本节拍内最近的空隙，再试可用目录节拍。原片仍有空隙时可以平移整镜，素材用尽则保留中心位置，维持卡位时长。
- **镜头字段**：`beat`（`domain.BeatID`）、`assetId`、`from`、`to`、`speed`（整段原片比卡位短时小于 1，否则为 1）、`fitted`、`sourceDuration`、`takenAt`、`bars`，与契约 `VideoCutShot` 一致；`anchor` 生成时都是 `false`。
- **结构自检**：写时间线前查一遍，照首版的“checking the timeline”：镜头时长等于卡位、卡位首尾相接、总长等于成片区间、没有废片、同一片段只出现一次；一镜不超过 12 秒、整片不超过 150 秒，即导出能渲染的（`domain.VenusSegments` 的上限，#899 评审）。卡位切在小节线上由切卡位保证（超长卡位再切开的切点除外），自检不查。不通过算生成失败（`busy`），记日志，不写残缺的时间线。
- **`arrange` 的事务**：SQLite 只有一个写锁，网络请求不能放在写事务里。候选要调相册的 `searchWindows` 与 `beatVectors`（决策 5），所以 `arrange` 分两段：
  1. **事务外算完**：读前面各步的结果（`venus-song`、`pick`、`shots`、`catalog`，只读），填卡位、取段（纯函数）、算候选（调相册），再做结构自检。每填完一个段落写一次 `filled_slots`，是一条单独的 `UPDATE`，自己一个事务，不跨相册请求。
  2. **最后一个短事务落库**：只写库、不发请求。先核对任务还在跑、没被取消，作品还在且仍是生成中（照首版 `save` 的做法：取消的任务什么也不存，`app/render.go`）；对不上就什么也不写、照取消处理。对得上就写时间线（修订 1，含候选）、把这一步与任务标成 `done`、作品转已完成、经 `startQueuedVenus` 让位并建任务。
  - G5 的候选在第 1 段里查相册，事务的边界没变。
  - 测试（`app/venusarrange_test.go`）：用一个会阻塞的相册替身，`arrange` 算候选时另起一个写事务，断言它不被挡住；作品在第 1 段里被删，断言第 2 段什么也不写。
- **契约要加的**（#842 的契约，归成片页，随 G4 改）：`VideoCutProgress` 加 `fewAssets`（布尔，“素材较少，成片可能重复”）与 `starredLeftOut`（整数，“N段星标素材无法使用”），成片页规格 M5“完成”要提示。
- 首版 `fill` 与第八版黄金比对原样保留，首版任务照旧用。

### 5. 候选：生成时每个卡位存 8 个

G5 第二轮已做（`domain/venuscandidates.go`、`app/venuscandidates.go`，`arrange` 的第 1 段里算）；`GET .../candidates` 由成片页第 9b 步读这里存下的候选。

PRD 3.1：每个卡位 6 到 8 个，不含已在片中的同一片段与黑名单，方向不符的排后，同一原片的其他片段可以在；验收“候选 ≥6 张的卡位 ≥95%”。按下面的先后凑满 8 个，去重，生成时已在片中的片段不存：

1. 决策 4 那份排好序的名单里没用上的片段，**只取这个画面自己的**（规划列的节拍、它们卡片的其他节拍、大纲给这个画面的卡片）；
2. 规划给这个画面写的 `query`，经相册的 `searchWindows`（首版二次编辑已用，`app/draftops.go` 的 `searchBeats`）按文字搜，窗口换算成覆盖它的片段（一个片段按它下面最好的窗口计分）；
3. 画面相似度：和这一镜片段的窗口向量均值最像的片段，向量照首版删除镜头的做法从相册读（每段原片读一次分析）；
4. 还不满 8 个：名单剩下的部分（拍摄时间离这个画面最近的卡片）补上。已用节拍的时间范围内还有足够长的未用画面时，可以贡献一个真实候选。若不足 6 个，在原片空闲区间补候选，优先用互不重叠的窗口。仍不足时，同原片的候选入点至少相隔半个镜头。每个卡位每个节拍最多一个候选，按原片的实际起止值与已有镜头判重，替换与删除时按当前时间线再次核对。

- **与原写法的出入**（用户 12-05 同意，[决定记录](../decisions/2026-12-04-venus-generate.md)）：原写法第 1 个来源是“排好序的名单”整份，而那份名单的最后一档是整个目录按拍摄时间排开，第 1 个来源就会把 8 个占满，第 2、3 个来源永远轮不到，和“风险”里“不够就加大第 2、3 个来源的取数”对不上。所以第 1 个来源只取画面自己的三档，目录的那一档挪到最后补空。
- **相似度在 Go 里算**（作者自定）：计算 Worker 的 `likeness` 一次只比一对，候选要“卡位数 × 片段数”次请求；改在 Go 里用同一个公式（窗口向量取均值、余弦）一次排完，不经 Worker。
- 相册的检索不可用时跳过第 2 个来源；读不到窗口向量（相册连不上）时跳过第 3 个来源，原片已删或分析已重做的那段不参与比较。都只记警告日志，不让生成失败。
- `arrange` 每个卡位统计存下的候选数，写进任务日志（`slotsWithSix`），供验收统计。
- 三个来源合并、去重以后统一排一次：方向与成片比例不符的排到后面，其余保持来源内的先后（不是按来源先后再排方向）。
- 每个候选按取段规则算好 `from`、`to`，和时间线一起存，删除补位直接取下一个，不再现算。
- **读候选**（`GET .../candidates`）：从存下的 8 个里先去掉已在片中的片段和这个卡位的黑名单，再把方向不符的排后，取前 6 个，契约 `VideoCutCandidates.items` 最多 6 个。
- 相册的检索不可用时跳过第 2 个来源，不让生成失败。
- 素材少的作品凑不满时照存，按验收线整体统计。

### 6. 失败与重试

`POST /projects/{id}/retry`（现在 501）按 `failure.step` 回去，`failure_retries` 加一，不设上限。首版的 `Retry`、`RetryAnalysis` 只接 `needs_input`，`Replan` 只认规划失败、还查首版的 `songs` 表（见“现状”），都接不上，所以**新写 Venus 的重试，参照 `Replan` 的写法**：在一个事务里把失败的任务改回 `queued`、`attempts` 清零、开新的规划 epoch（规划的轮数重新计），作品回到生成中；别的作品正在生成时作品回到排队中（写 `queued_at`，排在已经排队的作品后面），任务留在失败、等轮到时由 `startQueuedVenus` 经 `venusJobFor` 照同样的写法改回 `queued`（决策 1“什么时候建任务”）。同一个任务接着做，已完成的步骤按 `input_key` 复用，已完成的分析与规划不重做（PRD M5-3“重试不丢已分析结果，很快续上”）。

| 失败的步骤 | 重试另外做的 |
|---|---|
| `analysis` | 跳过的段改回分析中，以 `retry=true` 请相册重新分析；`analysis` 步骤的 `input_key` 随之变，从这一步重跑 |
| `generate` | 无，从停下的那一步接着做 |
| `generate`，`too_few_assets` | 这一轮（J5 做完之前）不能重试，回 `project_state`（409）；J5 之后照常重试，同上一行，见下 |

- **勾选的段全部分析失败**（P2）：算 `analysis`、`corrupt_file`（文件损坏），可以重试，重试会重新分析（上表第一行）。只是可用片段太少才算 `too_few_assets`。**这跟 PRD 3.1 第 170 行不同**：那里写“可用片段为 0 → 生成失败·素材不足”；这里按 PRD 3.3 第 225 行的“分析整体失败”和 M5-3 的“文件损坏”，因为全部分析失败多半是文件或分析服务的问题，重新分析有机会好。
- **素材不足之后**（P1，照 PRD；建树 12-04 方向同意、12-08 前不做，另开 issue）：照 PRD 3.1 第 170 行“生成失败·素材不足 →「回准备页」勾选更多段”与 M5-3 的“重试 / 回准备页”，成员可以回准备页再勾选、添加素材，再点“开始生成”重新生成。这和建树已合入的“从上传中起素材是快照”（[Venus 规格](../specs/venus.md#作品状态机)第 53 行）冲突，要改他的规格与代码，见 [J5](#j5-素材不足时回准备页再勾选p1-照-prd)。回准备页加了段以后重新生成走 `POST /generate`，建新任务（J5“本方案这边”）。这一轮按过渡做法：不给重试，提示新建作品。
- **重试**（P1，用户（陈信）定，原型做了照原型）：J5 做完以后，素材不足和别的原因一样给“重试”：原型 `prototype-desktop-v3.html` 第 443 行的失败态一律是“重试 / 回准备页”，PRD M5-3（第 381 行）同。服务端照上表第二行重试同一个任务；成员没加素材就点重试，再失败一次，无妨。**过渡期**（J5 做完之前，用户 12-04 定）：回不了准备页，同样的素材重试必然再失败，所以不给“重试”，服务端对它的 `POST /retry` 回 `project_state`（409）。
- **成片页要配合**（P1，成片页 M5-3，[#845](https://github.com/zhongwater123/A-NAS/issues/845)）：J5 做完以后，`too_few_assets` 的失败行照 M5-3：“生成失败·素材不足”+“重试”+“回准备页”。**过渡做法**（建树 12-04 定）：J5 做完之前，失败行写“素材不足，可以新建一个作品，多选一些素材”，不显示“重试”；“回准备页”按钮所有失败原因一律藏起来（#845 已这样做）。规则写在[成片页规格](../specs/venus-cut.md) M5-3，文案进 `ui/messages/cut.ts`。

- 连续失败 3 次起（`failure_retries` ≥ 2 时再失败），服务端记一条警告日志，带作品、步骤、原因与任务的最后一个错误（PRD M5-3“并记日志”）；页面的“多次失败，请联系我们”照契约由 `retries` 判断。

- 成员没有开启 VNAS 时，重试前要先开启；页面提示文案、以及“开始生成时就检查 VNAS”另问建树与产品（[决定记录](../decisions/2026-12-04-venus-generate.md)第 7 项）。
- 上传不进失败：PRD 的状态表里失败只有“分析整体失败 / 生成失败”，上传重试不好时转上传中断（PRD 3.3 作品状态机）。[开始页与准备页技术设计](venus-start-prepare.md)已这样做，成员在传输中心取消一段也一样，#852 正文“开工时定”的那一问由此有了答案。所以 `failure.step` 只会是 `analysis` 或 `generate`。建树 12-04 同意照 PRD 3.3 去掉上传失败（[J3](#j3-去掉上传失败)）：规格、技术设计与契约里的说法都已删。开始页卡片已按 `failure.reason` 显示原因（`screens/start/WorkCards.tsx`）。

### 7. 进度与估时照 PRD M5-1

**生成百分比**（`VideoCutProgress.percent`）：PRD 与契约都写“编排开始前显示‘—’，之后是已填卡位 / 总卡位”（[决定记录](../decisions/2026-12-04-venus-generate.md)第 9 项）。“编排开始”从 `arrange` 开始算（决定记录 U2）：

- `arrange` 开始前（分析、歌、规划期间）不给 `percent`，页面显示“—”；
- `arrange` 开始后 `percent` = 已填卡位 / 总卡位，总卡位取 `venus-song` 的结果。一个卡位的镜头与候选都算好才算已填；`arrange` 每填完一个段落把已填卡位数写进 `venus_projects.filled_slots`，读作品时换算；
- `arrange` 写完时间线是 100%，作品随即转已完成。

规划由 VNAS 一轮给出全部镜头，要几分钟到十几分钟，这段时间显示“—”，由估时行告诉成员还要多久；`arrange` 里填卡位快，候选要查相册，百分比在这一步里涨。原先定的“从 `pick` 开始算、规划期间 0%”会让开始页卡片停在“生成中0%”再跳到 100%，已改。

**估时**（`remainingSeconds`、`slow`；G8 第二轮已做：`domain/venusestimate.go`、`app/venusestimate.go`、`db/venusestimate.go`）：PRD M5-1 要有，验收要测“比预计慢”（决定记录第 11 项）。现在读作品时没有算，`app/venus.go` 只填了上传、分析与跳过的计数。读作品时由服务端算，三段相加：

| 阶段 | 剩下的时间 |
|---|---|
| 上传 | 没传完的字节 ÷ 本作品已传的速度（已交上来的段的总大小 ÷ 从开始上传到最后一段交上来的时间）；还没传完一段时不给估时。开始上传的时间现在没有记：`asset_added_at` 只是每段交上来的时间，所以 `venus_projects` 加 `upload_started_at`，转上传中时写 |
| 分析 | 没分析完的段数 × 每段的用时：本作品已分析完的段的平均；还没有就用本机最近几个 Venus 作品的；再没有就用默认值 |
| 生成 | 还没开始与正在跑的步骤（`venus-song` 到 `arrange`）的用时：本机最近几次 `venus` 任务各步的平均（`steps` 的起止时间）；还没有就用默认值；正在跑的步骤减去已经用掉的，不小于 0 |

- **每 30 秒刷新、不倒涨**：算出的值与上次给出的值都存在作品上；距上次不到 30 秒，给上次的值减去这段时间；到了 30 秒重算，新值大于上次的值减去这段时间时取后者。向上取整到分钟、最小“约 1 分钟”由页面做。
- **在哪里算**：不在读作品时写库：列表每 5 秒轮询，几个标签页会同时写同一个 SQLite。由后台的清扫（`sweepVenusEvery`）每 30 秒给上传中、排队中、生成中的作品算一次、写进上面几列，读作品时只取，再减去距上次写入过去的时间。
- **比预计慢**：第一次给出估时时记下它和当时的时间；从那时起用掉的时间超过它的 1.5 倍，`slow` 为 `true`，页面把估时换成“比预计慢，仍在处理”。
- 排队中不给估时（页面整行换成“排队中·上一条完成后自动开始”）；失败后重试从头重新估。
- 默认值（每段分析的用时、每步生成的用时）在实验 NAS 上用评测素材实测后写进规格的默认规则，不在代码里猜。**第二轮还没实测**（编码会话不访问实验 NAS；用户 12-05 定保持暂定，标明待实测）：先在[成片页规格](../specs/venus-cut.md) M5-1“估时行”写了暂定值，代码里同一组常量（`domain.VenusDefault*`），实测后两处一起改。写在成片页规格而不是 `venus.md`：M5-1 的规则在那里，`venus.md` 归建树。
- 分析用时要知道每段何时分析完：`venus_files.analysed_at`（J2 已加）。**每段的用时**按“从交上来、或上一段分析完（取晚的）到它分析完”算：相册一次分析一段，排队等前一段的时间不算这一段的（作者自定）。
- **写代码时补的**（作者自定）：第一次的估时不足 1 分钟按 1 分钟判断“比预计慢”，免得几秒的估时一到就变慢；排队中、上传中断、失败、已完成的作品，清扫把估时清掉，再上路时从头估；重试的那个事务也清掉。`upload_started_at` 在 `GenerateVenus` 转上传中时写（建树的代码，只加这一行）；上传中断后续传不重写，中断的时间会算进上传速度里。
- **重试以后**（第二轮评审第 1 轮 M1，用户 12-05 定按推荐改）：重试的任务接着做的那一步经公共的 `RestartStep` 再跑，`steps.started_at` 留着第一次开始的时间，不改它。所以 `venusJobFor` 把失败的任务改回 `queued` 时，在同一个事务里记下 `venus_projects.resumed_at`；估时里正在跑的那一步从 `max(started_at, resumed_at)` 算。本机各步的平均**跳过重试过的作品**（`failure_retries > 0`）的步骤：它们的用时里含着失败到重试之间的几个小时，不是这一步的用时；不用中位数，因为中位数仍会把这些样本算进去，样本少时照样被带偏。写估时还核对 `failure_retries` 没变（评审第 9 条）：清扫读到旧估时后、写回之前碰上重试，就不写。测试：`TestARetryHoursLaterNeitherShortensTheEstimateNorSkewsTheAverages`。

### 8. 段落名与{标签}（G6）

成片页规格 D5 的默认做法：生成完成时从卡片描述算一次、存下。`arrange` 的第 1 段里算（`domain/venusnames.go` 数词，`app/venusnames.go` 分词），写进时间线的 `parts[].label` 与作品的 `venus_projects.tag`（契约 `VideoCutProject.tag`，作品做好后才给）。

- **段落名**：这一段的镜头（每个卡位一个节拍）的描述（卡片描述里节拍的 `what`）里出现最多的名词，一样多取先出现的；取不到用“段落 N”。
- **{标签}**：目录里所有节拍的描述里出现最多的名词，一样多取先出现的；取不到用“海”。
- **分词**（用户 12-05 选 A）：Go 加 `github.com/go-ego/gse` v1.3.1（纯 Go，带词性标注），只用它的简体词典。名词取词性 `n` 开头的与 `s`（处所词，如“海边”）：gse 会把“小狗”“雪山”标成人名 `nr`，也算名词。去掉几个每条描述都可能说的词（画面、镜头、视频、场景、背景、前景，作者自定）。
- **为什么段落名也只取名词**（用户 12-05 同意）：PRD 写“内容词”，动词、形容词做段落名读不通（“走”“跑”）；PRD 3.1 与 M8-1 写明段落名和{标签}同一算法，所以都只取名词。
- **代价**（shared-dev 实测，2026-12-05）：`anas-api`（剪辑中心编进它里面）`-trimpath -ldflags='-s -w'` 从 51.4 MB 到 76.1 MB（+24.7 MB）：gse 的根包无条件内嵌日文、繁简中文与 idf 词典，只载简体也去不掉。载入简体词典约 1.2 秒、堆 +84 MB；所以每次起名时现载、用完就丢，不常驻。最坏情况（200 段 × 20 张卡 × 4 个节拍 = 16000 条 45 字的描述）分词约 9.1 秒，每个成片只算一次。
- **更省的做法不做**（用户 12-05 定：gse 照现在用，不改构建）：全仓库构建加 `-tags ne` 关掉 gse 的内嵌词典、剪辑中心自己只嵌 5 MB 的简体词典（`LoadDictStr`），二进制只大约 6 MB，但要改所有构建入口。PR 里照实写明上面的代价。
- 分词器载不了时不让生成失败：段落名用“段落 N”、{标签}用“海”，记警告。
- 换序后段落名跟着镜头走，由成片页第 9b 步做。

### 9. 示例作品（G7）

#709 D7 移到这里：示例作品原来只有列表和读项目的那条记录（“示例 · 0:30”，`app/venus.go` 的 `venusSample()`，归开始页），读时间线、候选、素材列表、导出、成片都回 501。做法照内置曲库（用户 12-05 定，[决定](../decisions/2026-12-02-venus-cut-page.md#示例作品852-g712-05)）：

- **装在哪里**：剪辑服务数据目录下的 `sample/`，三个文件：`timeline.json`（时间线原样，即 `venus_timelines.timeline_json`，带每个卡位的候选）、`videos.json`（`listVideoCutProjectAssets` 的回答）、`film.mp4`（预先渲染好的成片）。从一个用评测素材剪好、导出过的真作品手工取出，按[运行手册](../runbooks/install-videocut-sample.md)装到开发机和实验 NAS，部署时必须做；打包成子命令以后再说。原片和成片不进仓库。
- **开发、测试与 Fake 预览**：`videocut.Local` 启动时写一份程序生成的演示示例（`app/demosample.go`，同 `WriteDemoCatalog`）：0:30、横屏，6 段假视频，主歌 4 个两小节的卡位、副歌 7 个一小节的卡位，每个卡位 3 个候选；成片只是几个字节的占位，能下载、不能播。目录里有 `demo` 记号时每次按当前版本重写；装了真示例（没有记号）就不动。
- **怎么回答**（`app/venussample.go`）：每次请求都重新读文件，换示例不用重启。
  - 读时间线：原样回答，`canUndo`、`canRedo` 恒为 `false`；候选从同一份时间线里取（`CandidatesAnswer`），页面置灰、不能放入（12-02 决定第 2 条）；
  - 素材列表：`videos.json` 原样；
  - 导出：不渲染、不排队、不改状态，回答示例记录本身，`film.size` 填装好的成片大小，页面随即下载（12-04 决定第 4 条）；同一个 `requestKey` 再来、换一个都一样；
  - 成片：直接回 `film.mp4`，下载名 `示例.mp4`；
  - 编辑、撤销、重做照旧 `sample_read_only`（403）。
- **没装时**：上面几个接口回 404 `not_found`，开始页照常显示示例卡片，列表代码不动（用户 12-05 定）。装了但 `timeline.json` 读不出或不合格（没有镜头、卡位不从 1 连续编号、候选组数不等于镜头数）回 500，日志带 `the installed sample is not valid`。
- **这次不做**：帧、代理片和山景封面在 #885 的分支上，对所有作品都还是 501，等 #885 合入后再补（到时 `sample/` 加 `videos/`）。示例记录里的时长 30 秒、横屏、没有配乐都写死在 `venusSample()`：真示例要选横屏、30 秒左右的作品；示例成片页的预览没有配乐（示例的设置里没有歌），要不要给示例配歌待用户定。

## 数据

- `jobs`：重建，加 `venus_project_id`、`project_id` 可空、`kind` 放开 `venus`；领取、`JobGrant` 跟着改，`SaveReplay`、`Notices` 不改（决策 1）。另加 `vnas_waited`（秒，等 VNAS 的累计时间，U1）与 `vnas_since`（这一段等待从何时起，写代码时补：累计要知道正在进行的这段从哪里算起），以及等相册的同样两列 `photos_waited`、`photos_since`（用户 12-05 定，见失败路径），重试时都清零。
- `venus_projects`：加 `queued_at`（排队顺序，决策 1；迁移给排队中的作品填 `updated_at`）、`failure_step`、`failure_reason`、`failure_retries`、`few_assets`、`starred_left_out`（P3）、`filled_slots` 与 `total_slots`（决策 7；总卡位写代码时补进来，列表每行都去读歌这一步的结果太重）、`backfill_failing_since`（J1 旧数据补 `object_id` 时相册第一次查不通的时间）；这些列都由系统写，不改 `updated_at`（决策 1“排队顺序用 `queued_at`”）；估时加 `upload_started_at`、`estimate_seconds`、`estimate_at`（上次给出的值与时间）、`estimate_first`、`estimate_started_at`（第一次的值与时间，判断“比预计慢”）；{标签}加 `tag`（G6，决策 8）；重试后接着做的时间加 `resumed_at`（决策 7“重试以后”）。跳过的段数不另加列，按 `venus_files.analysis = 'skipped'` 算（`db/venus.go` 已有）。
- `venus_files`：加 `analysed_at`（决策 7）；`object_id` 见 [J1](#j1-venus_files-加-object_id)；`analysis_retried`（J2 的“失败再请一次”要在两次清扫之间记住，写代码时补）。
- `venus_timelines`：`project_id`（主键，外键 `venus_projects` 级联删除）、`revision`、`timeline_json`（段落、卡位、镜头，以及每个卡位的候选、黑名单与锚点）、`created_at`、`updated_at`。编排写入修订 1；读时间线、编辑与撤销重做的修订记录由成片页第 9a、9b 步加。
- 迁移都带 `Down`。

## 失败路径

| 情况 | 谁发现 | 怎样处理 |
|---|---|---|
| 相册分析未完成 | `analysis` 步骤 | 等待，不计次 |
| 单段分析失败、超长 | `analysis` 步骤 | 相册重试一次，仍失败就跳过、计数 |
| 素材在相册被删、进回收站 | 每步开始前与运行中每 10 分钟的 `checkAssets` | 跳过、计数；检查新跳过了素材时，任务不带这段立刻重跑（运行中的那次检查会先停下当前步骤），分析键随之变化，下游步骤重算（#837 评审） |
| 勾选的段全部分析失败 | `analysis` 步骤 | 失败 `analysis`、`corrupt_file` |
| 可用片段不够、目录为空 | `catalog`、`arrange` | 失败 `too_few_assets` |
| 导入的歌还在分析 | `venus-song` | 等待，不计次 |
| 导入的歌不可用且曲库没有可换的，或内置歌已被移出曲库 | `venus-song` | 失败 `service_down` |
| 缺本地模型、空间不足 | 任意步骤 | 失败 `service_down` |
| 计算 Worker 暂时不可用 | 任意步骤 | 首版的可重试故障，3 次后失败 `busy` |
| 相册连不上，或回答暂不可用、成员已停用（首版的 `WaitPhotos`） | 分析步骤、`checkAssets` | 等待，不计次；和等 VNAS 一样按累计时间算（`jobs.photos_waited`、`photos_since`），累计满 15 分钟失败 `service_down`（用户 12-05 定，代码评审第 1 轮 S1）。运行中每 10 分钟的检查查不通不打断正在跑的步骤 |
| VNAS 没开、没人接、连不上 | `pick`、`shots` | 等待，累计满 15 分钟失败 `service_down` |
| 规划 3 轮没有交回，或交回未知、不合格 | `pick`、`shots` | 每次按一轮计，自动重来；3 轮后失败 `planning_failed` |
| 结构自检不通过 | `arrange` | 失败 `busy`，记日志 |
| 连续失败 3 次起 | 写失败时 | 记警告日志 |
| 服务在两步之间重启 | 启动时 | 首版：从第一个没完成的步骤接着做 |
| 作品生成中却没有任务（上线前的旧作品、`object_id` 刚补齐） | 每 30 秒的清扫（`sweepVenusEvery` 进循环前先跑一次） | 经 `venusJobFor` 补建 |
| 旧数据补 `object_id` 时相册报这段不可用 | 清扫 | 那段标 `skipped`，照常建任务 |
| 旧数据补 `object_id` 时相册一直查不通 | 清扫 | 满 15 分钟失败 `service_down`（用户 12-05 定），让位 |
| 作品在生成中被删除 | 删除请求 | 先取消任务，再级联删除 |

## 代码架构

| 位置 | 内容 |
|---|---|
| `internal/videocut/db/schema.go`、`db/jobs.go`、`db/venus.go`、新 `db/venustimeline.go` | 迁移；任务挂 Venus 作品、领取按可空读；失败落库；时间线表 |
| `internal/videocut/app/steps.go`、`runner.go` | `venus` 种类的步骤表；各步骤与 `checkAssets` 按种类不停下等成员；`settleJob` 对 `venus` 种类翻译失败、跳过 `releaseSong` |
| `internal/videocut/app/planning.go`、`briefs.go` | `templateOf` 给 `venus` 种类 `plan-v4`；模板校验认它 |
| 新 `internal/videocut/app/venusjob.go` | 建任务（`venusJobFor`）、让位并建任务（`startQueuedVenus`）、清扫补建、收尾、结局翻译、`POST /retry`（新写，参照 `Replan`） |
| `internal/videocut/db/venus.go` 的 `StartQueuedVenus`；`app/venus.go` 的 `DeleteVenusProject`、`SweepVenus`、`sweepVenusEvery`；`app/projects.go` 的 `RemoveAccount` | `StartQueuedVenus` 返回被启动的作品 id、按 `queued_at` 取；三处调用改调 `startQueuedVenus`；清扫加补建；`sweepVenusEvery` 进循环前先跑一次 `SweepVenus`；`app/venusassets.go` 的 `arrived` 转排队中时写 `queued_at` |
| 新 `internal/videocut/app/venusmusic.go` | 歌的步骤与 `GET /song` |
| 新 `internal/videocut/domain/venusfill.go`、`venuscandidates.go` | 填卡位、取段、候选（纯函数） |
| 新 `internal/videocut/app/venusestimate.go`，`app/venus.go` 的 `venusSummary` | 生成百分比与估时，读作品时填进 `progress` |
| `internal/videocut/protocol/handler.go` | `GET /song`、`POST /retry` 不再回 501 |
| `ai/anas_videocut/prompts/plan-v4.md`、`algo/music.py`、`algo/plan.py`、`ops/brief.py` | 模板、不合并的开关、备用节拍 |
| `internal/videocutcompute/messages.go` | `PlanBriefRequest` 加 `venus`（用户 12-05 选 A，见决策 3；`starred` 12-07 删去） |
| `internal/videocut/domain/testdata/` | Go 与 Python 共读的样例 |

`venus.go`、`venusassets.go`、`db/venus.go` 与开始页卡片是建树负责的代码，改动在 PR 里单列，请他审。下面 J1、J2 会让这份清单变长。

## 建树的审核结论

下面几条会改到建树（liangjianshu）负责的代码、规格或 issue 正文，由他定。他 2026-12-04 审过（[#852 评论](https://github.com/zhongwater123/A-NAS/issues/852#issuecomment-7415620982)），结论写在每条开头，本设计已照改。

### J0 #852 单独一个 PR（选项 B）

- **结论**（建树 12-04）：不同意并进 #837，选 B。#852 从 `feat/venus-cut` 另拉分支（`feat/venus-cut-852`），单独开一个 PR，目标设为 `feat/venus-cut`。照样能接导出线，又能单独审：12-04 复盘定了“一个子 issue 一个 PR”，#719 一个 PR 一万四千行评审了 5 轮，#837 不再加上编排。
- **改什么**：[#852](https://github.com/zhongwater123/A-NAS/issues/852) 正文“#719 与 #837 合入后从 `videocut-center` 拉分支”那句，改成“从 `feat/venus-cut` 拉分支 `feat/venus-cut-852`，单独开 PR，目标 `feat/venus-cut`；PR 描述写 `Closes #852`”。
- **为什么不等 #837**：#837 要等成片页整体做完才合，成片页的导出线（第 9a 步）又要先有 #852 的时间线，12-06 检查点要在真数据上跑通。PR 目标是 `feat/venus-cut`，合进去以后导出线就能接上，不用等 #837 合回 `videocut-center`。
- 决定记录第 7 项“开始生成时就检查 VNAS”，建树在审核里列为建议、倾向做；他另建议给 `venus` 种类定更紧的时效预算。用户 12-05 定两条都在 G1–G4 之后再做（[决定记录](../decisions/2026-12-04-venus-generate.md)“建树 12-04 的审核结论”），这一轮本设计不改（仍是等 VNAS 累计 15 分钟后失败，U1）。

### J1 `venus_files` 加 `object_id`

- **结论**（建树 12-04）：同意，附带补旧数据（见下面“旧数据”）。
- **改什么**：`internal/videocut/db/schema.go` 的 `venus_files` 加 `object_id TEXT NOT NULL DEFAULT ''`（新迁移，带 `Down`）；`app/venusassets.go` 的 `AddVenusAsset` 在已经查到的 `looked[0]` 里取 `ObjectID`，和 `asset_id`、`asset_added_at` 一起存；`db/venus.go` 读写这一列。[开始页与准备页技术设计](venus-start-prepare.md)的数据一节补一行。
- **为什么**：任务的资产表 `job_assets.object_id` 是 `NOT NULL`（`db/schema.go`），分析步骤的 `analysisKey` 与 `checkAssets` 都按 `ObjectID` 比对（`app/steps.go`）。建任务在 `arrived` 的事务里，那时拿不到 `object_id`；临时去相册查又要在事务里发网络请求。`AddVenusAsset` 本来就查到了，只是没存。不改的话 G1 建不起任务。
- **旧数据**：加列以前已上传的段（实验 NAS、预览上的作品）`object_id` 是空的，建任务会失败。选**由清扫向相册补齐**：
  - 清扫（每 30 秒，`sweepVenusEvery` 进循环前先跑一次）找出上传中、上传中断、排队中、生成中、失败的作品里 `asset_id` 不空、`object_id` 为空的段，按作品用它的 `grant_id` 向相册 `Lookup`（在事务外），再用一个短事务写回 `object_id`，不改 `updated_at`（决策 1）。
  - **相册确认这段已不可用**（被删、进回收站）：`object_id` 不填，在同一个短事务里把这段的 `venus_files.analysis` 写成 `'skipped'`（现有的列，读作品时的跳过计数已经会算），同决策 1 原因表“素材在相册被删”。这样“已确认不可用”和“还没查到”在库里分得开。
  - `venusJobFor` 只把“`object_id` 为空且 `analysis = 'skipped'`”的段当跳过、照常建任务；快照里还有别的 `object_id` 为空的段时先不建任务，作品留在生成中。清扫补齐（或标了跳过）后，同一次清扫的补建（决策 1“补建漏掉的任务”）把任务建上。最多晚一次清扫，只有旧数据会走到。
  - **相册一直查不通**（连不上、授权没了，`Lookup` 报错而不是回答“不可用”）：用户 12-05 定，和 U1 同一个规则，等满 15 分钟按 `service_down` 失败。`venus_projects` 加 `backfill_failing_since`：生成中、因为补不齐还没有任务的作品，`Lookup` 第一次失败时写下当时的时间，查通了就清空；清扫发现距它满 15 分钟，就在一个事务里把作品写成失败（`generate`、`service_down`，不改 `updated_at`）、清空这一列、经 `startQueuedVenus` 让位，不让全 NAS 的队列跟着卡住。成员可以重试：照决策 6 `generate` 那一行回生成中，`venusJobFor` 再等补齐，计时重新开始。上传中、排队中的作品查不通只是下次清扫再查，不计时。
  - **为什么不选“建任务时对空值单独处理”**：建任务在 `arrived`、让位的写事务里，那时去相册查就是在写事务里发网络请求（必须改 3 刚去掉的那种）；不查就只能先放一个空的 `object_id` 进 `job_assets`，`analysisKey` 与 `checkAssets`（`app/steps.go`，首版代码）都按它比对，要在首版的步骤里为空值另加分支。清扫补齐只多一段 Venus 自己的代码，首版不动，补齐以后和新数据走同一条路。
  - 测试：
    - 造一个 `object_id` 为空的生成中作品，跑一次清扫，断言 `object_id` 已写、任务已建、`updated_at` 没变；
    - 相册报这段已删：跑一次清扫，断言那段 `analysis = 'skipped'`、任务已建好（同一次或下一次清扫）、快照里那段标跳过；
    - 相册查不通：清扫照常跑，时钟拨过 15 分钟，断言作品失败 `generate`、`service_down`，排队中的下一个作品转生成中并有了任务；查通后再重试，断言任务建好。

### J2 上传期间由谁推进分析状态

- **结论**（建树 12-04）：同意。M5-1 的验收靠它；任务的 `analysis` 步骤只读 `venus_files`，照下面“本设计跟着改的”简化。这一轮做。
- **改什么**：从上传中起，由清扫（`app/venus.go` 的 `sweepVenusEvery`，每 30 秒）给上传中、上传中断、排队中、生成中的作品，以及已完成、导出中、已导出作品里成片页新加的视频（#880，[决定记录](../decisions/2026-12-02-venus-cut-page.md)第 39 条），查一次相册里 `analysis = 'running'` 的段的分析状态，写进 `venus_files.analysis`（`done` 或 `skipped`）与 `analysed_at`；单段失败时以 `retry=true` 请相册再分析一次，再失败标 `skipped`。涉及 `app/venus.go`、`app/venusassets.go`、`db/venus.go`；[Venus 规格“分析”](../specs/venus.md#分析)补一句“上传期间由服务端定时向相册取分析状态，单段失败重试一次”，[开始页与准备页技术设计](venus-start-prepare.md)补“谁推进分析状态”。
- **为什么**：`AddVenusAsset` 每段交上来时标 `running`、请相册开始分析，之后没有代码再把它改成 `done` 或 `skipped`（只有 `app/venus.go` 读计数、`db/venus.go` 统计）。本设计的任务要到生成中才建，所以上传中和排队中“分析 N/M”一直是 0。PRD 3.2 要求每段上传完就分析，M5-1 的验收是“传 20 段 → 分析计数在最后一段传完前已经在变”，过不了；估时的分析一段也靠这些数据。
- **本设计跟着改的**：任务的 `analysis` 步骤直接读 `venus_files` 的结果，只等还在 `running` 的段，不再自己请相册分析；被删、进回收站仍由 `checkAssets` 处理（决策 1）。

### J3 去掉“上传失败”

- **结论**（建树 12-04）：同意，照 PRD 3.3 去掉上传失败。他 12-03 评论里“失败在上传那一步的作品照常可以重试，回到上传中”作废。规格、技术设计、契约里那几处由本方案随这次修订改。
- **改什么**：PRD 3.3 的失败只有“分析整体失败 / 生成失败”，上传重试不好转上传中断（第 199、219、225 行），[开始页与准备页技术设计](venus-start-prepare.md)第 186 行已经这样做。下面几处原来还写着上传失败：
  - [Venus 规格](../specs/venus.md)第 49 行，失败的进入条件“上传整体失败、分析整体失败或生成失败”→“分析整体失败或生成失败”（已改）；
  - [开始页与准备页技术设计](venus-start-prepare.md)第 74 行括号里“失败在上传步骤的作品重试后回到上传中”→ `POST /retry` 记报到的理由改为“重试后回到排队中或生成中，上次报到在失败之前”（已改）；
  - 契约 `VideoCutFailure.step` 的 `upload`（`api/components/videocut.yaml`）→ 删去，只留 `analysis`、`generate`（已改，用户 12-05 定和网页替身一起改：`web/src/videocut/mocks/fake.ts` 的 `retry` 不再回上传中，`mocks/handlers.test.ts` 那条测试改成分析失败后重试）；
  - #852 正文第 3 节“上传整体失败…作品转‘失败’，步骤是上传”→ 删去；第 4 节“开始页卡片显示上传失败的原因”→“开始页卡片显示分析或生成失败的原因”；`POST /retry` 那条“按失败的步骤回去：上传 → 上传中（算一次报到，网页接着传），分析、生成 → 重新排队或编排”→“按失败的步骤回去：分析、生成 → 重新排队或编排（算一次报到）”；验收“上传、分析、生成各失败一次”→“分析、生成各失败一次，上传中断一次”（issue 正文，推送时一起改；这两句后半的“配乐不可用换歌后重试不计次数”契约里已经没有配乐不可用，草稿按删掉写，推送前请用户确认）。
- **为什么**：PRD 3.3 的状态表没有上传失败；`failure.step` 只会是 `analysis` 或 `generate`（决策 6）。留着 `upload` 会让网页和测试去覆盖一个走不到的分支。

### J4 内置歌在开始生成后被移出曲库

- **结论**（建树 12-04）：**这次不做**。他 12-04 在 #709 D19 定了“生成后内置歌被曲库换掉先不管，按现状交付”。不做时按本设计已有的兜底：`venus-song` 读到这种歌，失败 `service_down`（决策 2“歌仍不可用”），他接受；`replaced.from` 也先不加。12-08 之后另开 issue 做 A 方案（自动换成曲库的默认歌，带 `song.replaced`）。
- **撤回的**：原先这里提的“把 `replaceUnusable` 放宽到内置歌、契约 `replaced` 加 `from`、改开始页技术设计第 91 与 153 行为自动换歌”都不做。开始页与准备页的规格第 97 行、技术设计第 91 行原来写“留给编排（待定）”，用户 12-05 让顺手改成按 `service_down` 处理、链到这里，只改了这两行。契约里本来就还没加 `from`，网页代码里也没有用到 `replaced.from` 的地方（12-05 查过 `web/src`），不用回退代码。
- **原先为什么提**（留给 12-08 之后的 issue）：开始生成后成员不能换歌（PRD v0.5 3.4），留给编排只能失败；导入歌已经是自动换回、不进失败态，内置歌被系统更新移出曲库同样不是成员的错，照同样的做法最一致。

### J5 素材不足时回准备页再勾选（P1 照 PRD）

- **结论**（建树 12-04）：方向同意，**12-08 前不做**，另开 issue。要放开“素材定死”的规则、改准备页和骨架的跳转，还要确认相册授权能不能补进新加的段，范围太大。先按过渡做法（见下面“过渡做法”）。下面“改什么”“本方案这边”留给那个 issue，这一轮都不做。
- **改什么**（P1 照 PRD，用户选 A，要改建树已合入的“开始上传后素材定死”）：
  - [Venus 规格](../specs/venus.md#作品状态机)第 53 行“从上传中起素材和设置都是快照……想换素材就删掉这个作品再新建”→ 加例外：“失败·素材不足”的作品可以回准备页，再勾选清单里没勾的段、添加素材（设置仍不能改），点“开始生成”后只上传新勾选的段，已传的不重传；状态表第 49 行“失败”的下一步加“素材不足 → 回准备页改勾选 → 上传中”；
  - [开始页与准备页规格与技术设计](venus-start-prepare.md)：准备页对这种失败的作品可编辑勾选与添加素材（现在从上传中起只读）；`PATCH /files`（勾选、星标）、添加素材与 `POST /generate` 接受“失败·`too_few_assets`”这一态（现在回 `project_state`）；`POST /generate` 从失败转上传中、清掉 `failure`、`failure_retries` 照旧累计；设置快照不变；
  - 代码：`app/venus.go`、`app/venusassets.go` 里判断能否改勾选、添加、开始生成的状态检查；网页准备页的只读判断（`screens/prepare/`）。
  - **骨架的页面跳转**（`web/src/videocut/lib/pages.ts`，大家共用，经骨架负责人审）：现在开哪个页面只由作品状态决定，`failed` 映射到成片页，`pageOf` 只让导入中、待生成、上传中断进准备页，文件头写明“pages never move themselves”，网页里也没有任何“回准备页”的跳转，所以失败的作品进不了准备页。要加：失败的作品能从成片页手动切到准备页（`pageOf` 加一个手动去准备页的入口，或单独给“回准备页”的导航）；`editable`（现在只认导入中、待生成）放行“失败·`too_few_assets`”。归建树。
  - **顺带提的既有缺口**：别的失败原因（服务繁忙、文件损坏、服务中断）的“回准备页”同样缺这个跳转，是这一轮之前就有的，和上一条一起做；那几种进去应是只读。
- **本方案这边**（随 J5 的 issue 做）：重新开始生成时，作品照常经上传中 → 排队中或生成中；原任务的快照不含新勾选的段，所以**不复用原任务**：`venusJobFor` 加一条，作品已有的任务是失败的、且它快照里的资产和作品现在勾选并已交上来的资产不同，就在同一个事务里删掉旧任务（步骤、轮次随外键级联）、建新任务；相同就照常复用（决策 1）。按快照比，不按失败原因比：`POST /generate` 会清掉 `failure`，到 `arrived` 时已经看不到原因。已分析的段由相册按分析身份复用，不重算。建树的 `POST /generate` 只需转上传中、清掉 `failure`，不用碰任务。J5 做完以后，成片页 M5-3 素材不足时照原型给“重试 / 回准备页”，`POST /retry` 接受它（决策 6）。测试：素材不足 → 回准备页加段 → 重新生成（直接生成与先排队两条路），断言旧任务已删、新任务的快照含新加的段。
- **过渡做法**（建树 12-04 定，这一轮照做）：
  - 素材不足不给重试：成片页 #845 的失败行写“素材不足，可以新建一个作品，多选一些素材”，不显示“重试”；服务端对它的 `POST /retry` 回 `project_state`（409，决策 6）。
  - “回准备页”按钮一律藏起来，所有失败原因都一样；跳转做好之前不做只读跳转。#845 已经这样做了。
- **为什么**：PRD 3.1 第 170 行“生成失败·素材不足 →「回准备页」勾选更多段”，M5-3 失败态给“重试 / 回准备页”，原型的失败态也是这两个按钮；用户 12-04 选照 PRD。

## 考虑过的替代方案

- **编排写成任务之外的独立流程**：要重做断点续做、重试与取消，首版任务已经有了。
- **给 Python 的 `fill` 加 Venus 模式**：生成能少写一些，但成片页的编辑还要在 Go 里再写一遍同样的取段与补位，两份实现会对不上。
- **在 `projects` 里给 Venus 作品造影子行**：见决策 1。

## 实施顺序

#852 单独一个 PR：分支 `feat/venus-cut-852` 从 `feat/venus-cut` 拉，PR 目标 `feat/venus-cut`，描述写 `Closes #852`（建树 12-04 选 B，见 [J0](#j0-852-单独一个-pr选项-b)；[决定记录](../decisions/2026-12-04-venus-generate.md)第 1 项）。子票 G1–G4 是这个 PR 里的提交，不各开 PR。G1 依赖 J1；分析计数在上传期间涨依赖 J2。

| 顺序 | 子票 | 依赖 | 这一轮 |
|---|---|---|---|
| J1 | `venus_files` 加 `object_id`，清扫补齐旧数据 | 无 | 做 |
| J2 | 清扫推进上传期间的分析状态 | 无 | 做 |
| G1 | 迁移（含 `queued_at`）、建任务、让位并建任务、清扫补建、结局翻译、失败落库、`POST /retry` | J1 | 做 |
| G2 | Venus 的歌、切卡位、`GET /song` | 无 | 做 |
| G3 | Venus 模板、`slotted` 不合并、星标、两边样例 | G2 | 做 |
| G4 | 填卡位、取段、素材不足、`arrange` 的两段事务、写时间线、生成百分比 | G1–G3 | 做 |
| G5 | 候选 | G4 | 第二轮做（`feat/venus-cut-852-next`） |
| G6 | 段落名与{标签}（成片页 D5 定后） | G4 | 第二轮做（gse 分词，用户 12-05 定） |
| G7 | 示例作品（#709 D7，[决策 9](#9-示例作品g7)）：时间线、候选、素材列表、导出、成片按只读回答；帧、代理片、封面等 #885 | G4、导出 | 12-05 做（`feat/venus-cut-852-g7`） |
| G8 | 估时与“比预计慢”，实测默认值写进规格 | G1、G4 | 第二轮做（默认值暂定，待实测） |
| J4 | 内置歌被移出曲库后自动换歌 | — | 往后放，12-08 后另开 issue |
| J5 | 素材不足时回准备页再勾选 | — | 往后放，另开 issue |

12-06 检查点要导出线在真数据上跑通，所以这一轮只做 J1、J2 与 G1–G4（建树 12-04 定），不带候选也能出时间线、接上导出（成片页第 9a、11 步）。G5–G8 之后补；G8 做完之前生成中显示没有估时的样子（契约允许缺省）。

## 验收

逐条对上 PRD 3.0 与 M5 的数字，在实验 NAS 上用三套评测素材测：

| PRD | 要求 | 怎么测 |
|---|---|---|
| 3.0 时效 | 30 分钟素材：上传完到成片可看 ≤30 分钟；点开始生成到成片可看 ≤60 分钟 | 三套素材各跑一次，取作品转上传中、最后一段交上来、转已完成的时间（`venus_projects` 与 `steps` 的时间戳） |
| 3.0 结构硬约束 | 时长 = 卡位、总时长 = 主歌 + 副歌（超过导出上限时截到上限内），全部通过 | `arrange` 的结构自检（决策 4），不通过即生成失败；测试里对每套样例断言 |
| 3.0 候选 | 候选 ≥6 张的卡位 ≥95% | `arrange` 统计每个卡位存下的候选数，写进任务日志；三套素材合计（G5 做时测，这一轮不测） |
| 3.0 质量 | 10 分制 ≥6 分的占七成以上；改到满意手改 ≤10 次 | 人工评分与内测埋点（成片页的编辑事件），不在本 issue 的自动测试里 |
| M5-1 | 传 20 段，分析计数在最后一段传完前已经在变 | 依赖 J2（[建树的审核结论](#建树的审核结论)），这一轮测 |
| M5-1 | 人为拖慢一个任务要显示“比预计慢” | 测试里把一步的用时拉长到估时的 1.5 倍以上，断言 `slow`（`app/venusarrange_test.go` 的 `TestAProjectHeldUpPastItsEstimateIsSlow`） |
| M5-3 | 重试不限次、不丢已分析的结果；3 次起提示并记日志 | 测试：失败三次再重试，断言分析与规划步骤没有重跑、日志有警告 |

## 风险

- **时间**：离 12-06 检查点两天，G1–G4 都要写完并在实验 NAS 上跑一次真规划。应对：先最小链路；进度落后时在 #852 说明。
- **时效预算**：PRD 3.0 要上传完到成片可看 ≤30 分钟，分析 + 规划 + 编排都在里面。首版规划的时限是每轮 20 分钟没有调用就结束、整轮最长 65 分钟、最多 3 轮（`app/planning.go`），最坏情况远超 30 分钟。应对：一轮出一版，调用比首版少一半；先在实验 NAS 上量正常情况的用时，写进[验收](#验收)的记录；超出时在 #852 说明。建树 12-04 建议现在就给 `venus` 种类定更紧的时限，用户 12-05 定在 G1–G4 之后再做。
- **规划质量**：模板改了，质量只能人工看。应对：三套评测素材各出一条对比，差就调模板。
- **首版种类不能受影响**：不停下等成员、收尾、重试都按种类分支，首版的 `needs_input` 与 `save` 照旧。应对：首版任务的现有测试全过，第八版黄金比对不变。
- **VNAS 不可用**：规划在成员的 VNAS 里跑，内测账号没开 VNAS 就生成不了，等 15 分钟后失败。应对：开工前在实验 NAS 上确认测试账号都开了；“开始时就检查”建树 12-04 建议做（倾向在 `POST /generate` 与让位时查规划授权），用户 12-05 定在 G1–G4 之后再做（[J0](#j0-852-单独一个-pr选项-b)）。
- **候选不够**：素材少时凑不满 6 个。应对：三个来源，按验收线统计；不够就加大第 2、3 个来源的取数。
- **估时不准**：规划在 VNAS 里跑，几分钟到十几分钟不等，首次估得太短就很快显示“比预计慢”。应对：默认值用评测素材实测，有了本机的历史就按历史算。
- **重建任务表**：实验 NAS 上已有首版任务的数据。应对：迁移在开发机上带首版数据测 Up 与 Down。

## 关联

- 规格：[Venus](../specs/venus.md)、[Venus 成片页](../specs/venus-cut.md)、[开始页与准备页](../specs/venus-start-prepare.md)
- 技术设计：[成片页](venus-cut.md)、[开始页与准备页](venus-start-prepare.md)、[剪辑中心](videocut-center.md)、[规划会话](videocut-planning-session.md)
- 决定记录：[2026-12-04 Venus 生成与编排](../decisions/2026-12-04-venus-generate.md)
- ADR：[0038](../adr/0038-keep-montage-media-in-the-photo-library.md)、[0041](../adr/0041-edit-venus-films-on-one-timeline-per-project.md)
- Issue：[#852](https://github.com/zhongwater123/A-NAS/issues/852)、[#836](https://github.com/zhongwater123/A-NAS/issues/836)、[#845](https://github.com/zhongwater123/A-NAS/issues/845)、[#709](https://github.com/zhongwater123/A-NAS/issues/709)、PR [#837](https://github.com/zhongwater123/A-NAS/pull/837)
- 代码：[`internal/videocut/`](../../internal/videocut/)、[`ai/anas_videocut/`](../../ai/anas_videocut/)

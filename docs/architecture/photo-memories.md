# 相册回忆实施方案

状态：draft（离线实验已过隐私闸门和“推得对”闸门，实验 NAS 实测待做；相册服务里还没有实现）
更新时间：2026-12-11

本文把[回忆规格](../specs/photo-memories.md)落到现有的相册服务、AI Worker 和 Web 相册上：存什么、谁来算、什么时候算、接口和界面长什么样、分几步做。产品行为以规格为准，规则的来历与数字见[离线实验报告](../research/photo-memories-offline-experiment.md)。方案尽量复用已有的东西：持久任务表与[三类工作的门控](photo-ai.md#门控与三类工作)、Worker 的单连接协议、剪辑中心的关键帧描述（[任务与调度](photo-ai.md#任务与调度)）、人物库的开关与清除（[人物与宠物](photo-people.md#关闭与清除)）、AI 聚合页与幻灯片。

## 目标与范围

第一版完成后，成员可以：

- 在 AI 聚合页最上面看到今天的 0–3 个回忆，每个是一张封面、一个标题和一句“为什么是今天”；没有回忆的日子这一行不显示；
- 点开后全屏按时间播放入选照片，可以存成相册、收藏、隐藏这个回忆、少推这一类、把某张照片从回忆里去掉；
- 在“本地 AI 设置”里按图库关闭回忆。

第一版只做离线实验里验证过的三类：**那年今日、事件、出游**。团队图库的主人评审（闸门 ②，严格口径下限 0.870）只覆盖这三类。

不在第一版：

- **人物与宠物、主题**。规则已定（R3、R4），但还没有在带人物库和校准标签的真实图库上评过，评过再开（见“步骤”第 9 步）。
- **宝宝月龄**（R7），还没定。
- **推送和公共出口**。产品里还没有推送通道，站内通知目前只给管理员用（[`NotificationCenter.tsx`](../../web/src/desktop/NotificationCenter.tsx)）；墨水屏的规格写明照片不上屏（[第二批](../specs/eink-screens-second-batch.md)）；桌宠读照片走助手的只读工具。离线实验里已经写好、并在隐私闸门里验过的“推送时段、每周条数、公共屏不出人脸”留到这些出口要接回忆时再定（规格“待定”）。
- **视频、成片、助手读回忆、跨图库**，与规格的非目标一致。

## 和现有代码的差距

| 需要 | 现在有什么 | 怎么补 |
| --- | --- | --- |
| 照片的拍摄地点（出游、标题的城市） | Catalog 不存 GPS，读照片详情时从 EXIF 现解析（[`photometadata.go`](../../internal/photos/photometadata.go)） | 新迁移给 `objects` 加坐标，导入时写，旧照片补算；城市查询见“地点” |
| 每天算一遍 | 只有空闲时领任务的持久队列，没有定时任务 | 每个图库一条 `memories/v1` 任务，用 `not_before` 排到下一天 |
| 重要性、文档分、敏感分、连拍、清晰度、闭眼 | 只有向量、检测、人脸、文字 | 向量上的分数在 Go 里算；要读画面的在 Worker 里加一个操作 |
| 照片描述和标题 | 只有剪辑中心的卡片描述 `describe_frames` | 照它加 `describe_photos` 与 `write_title` |
| 成员各自的隐藏、少推、收藏、展示记录 | 没有按成员、只有本人可见的行为存储；活动记录是给管理员看的 | 新建三张表，不进 `audit_events` |

## 处理流程

```
导入 ─→ 缩略图 ─→ 向量 / 检测 / 人脸（已有）
                    └─→ 回忆信号 memories-signals/v1（新）
每天，空闲时 ─→ 每个图库一遍 memories/v1：召回 → 过滤 → 排序 → 多样性 → 写 stories
                    └─→ 要展示的故事 ─→ memories-title/v1：描述 3–5 张 → 写标题 → 校验
成员打开 AI 聚合页 ─→ 读 stories ─→ 按 Policy 和成员的决定再过滤 ─→ 展示，记一次展示
```

### 地点

- 新迁移给 `objects` 加 `lat`、`lon`（EXIF 原值，不换算）和 `place_id`。导入时元数据已经解析过一遍，顺手写入；旧照片由一次性的补算任务读 EXIF 写入，不需要 Worker。`objects.location_removed` 为真的照片不写坐标。
- 城市用 GeoNames cities1000 加中文别名离线查询，只到城市一级（S5）。数据随 release 交付，用清单固定来源与 SHA-256，和模型一样走 [ADR 0016](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md) 的通道；设备不联网。
- 规格“不由 AI 推断精确位置”（[相册规格](../specs/photo-library.md)）不受影响：坐标只来自 EXIF，城市是查表。

### 回忆信号（`memories-signals/v1`）

每张照片只算一次、以内容对象为键（副本共用，同 `embeddings`），放进一张通用信号表：

```text
photo_signals(object_id, derivation, model, values, created_at)
```

`values` 是一段 JSON，缺的项是 null，不是 0（规格 D2）。分两部分算：

- **在相册服务里算**，只用已存的图像向量，不需要 Worker：
  - 重要性：线性小头，768 个权重加一个偏置，权重随 release 交付；
  - 文档分（S3）和敏感画面的向量查询（S7 的第一路）：和文字查询向量的余弦，查询向量照 AI 聚合的做法缓存在 `query_vectors`。
- **在 Worker 里算**：新操作 `photo_signals`，输入物体检测已有的 1600 px 输入（同一原图对象的检测、人脸任务连续执行时共用一次渲染），返回：
  - 清晰度：拉普拉斯方差，以及 4×4 分块里最高的一块；
  - 曝光：平均亮度、过白和欠曝的占比；
  - 构图哈希：64 位 pHash；
  - 敏感画面的两个分类器分数（S7 的第二、三路）；
  - 每张人脸的眨眼系数（S4），人脸框取人脸任务已存的结果。
- 连拍堆（S2）不是单张照片的属性，在每天那一遍里按时间和向量现算（见下节）。
- 新增的两个分类器和人脸关键点模型都要进模型清单，`memoryBytes` 写进清单，由门控在加载前核对（[资源策略](photo-objects.md#资源策略)）。三个模型的许可都只记录过，见“隐私与合规”。

### 每天一遍（`memories/v1`）

- **在哪算**：全在相册服务（Go）里算（D3）。Worker 不知道照片属于谁，也不该知道。
- **怎么排**：每个开着回忆的图库在 `jobs` 里有一条 `memories/v1` 任务，`not_before` 排到图库所在时区的下一个凌晨 4 点（R2 的一天以 4 点分界）。算完把自己排到下一天。
  - 属于[相册自己的后台工作](photo-ai.md#门控与三类工作)：只在空闲时领。
  - 当天没算成就沿用上一批故事；过了当天还没算的不补算，直接算今天。
  - 有新照片不触发重算：故事都按拍摄日期锚定，当天新拍的照片要到周年才进回忆。
- **读什么**：
  - 全库读拍摄时间、坐标、信号、人脸归属和回收站状态；
  - 向量只读当天候选故事里的照片（几百张），不常驻内存（[ADR 0028](../adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md)）。
- **算什么**：照离线实验的 `memories_pipeline.run_user`（一天），规则以规格为准：
  - 召回：那年今日按 1.5 小时切段，事件按 6 小时切段，出游按常驻城市；
  - 过滤：S3、S7、回收站、隐藏人物；连拍归堆；
  - 排序：K1 到 K4，封面 K5；
  - 多样性：V1 选片（含近似重复的三条硬线），V2 配额与冷却，R6 跨天去重和同一周共用照片。
- **写什么**：

  ```text
  stories(library_id, story_key, kind, anchor_date, picks, cover_asset, score, computed_on, created_at)
  ```

  `picks` 是按时间排好的资产 ID 列表。故事和入选照片按图库存，共享图库全家同一份（D2）。故事是派生数据，随时可以删掉重算，不进必备备份。
  - 冷却和跨天去重要知道“过去 365 天给谁展示过什么”：从 `story_views` 读。
  - 写入在一个事务里完成：先删当天旧的，再写新的。同一天重算两次，故事键不变（规格“边界与失败”）。
- **开销**：
  - 开发机上限制成 8 个逻辑核，合成图库 10 万张每天 39 秒 CPU、峰值 634 MiB；公开数据 4.7 万张约 4 秒。门槛是 5 分钟（[离线实验报告](../research/photo-memories-offline-experiment.md)）。
  - Go 实现预计不会更慢。实验 NAS 上的实测是第 10 步的验收条件。

### 标题（`memories-title/v1`）

- **什么时候做**：只给当天要展示的故事做，每天最多 3 个。在 `memories/v1` 完成的事务里排队，也属于相册自己的后台工作。
- **怎么做**：照剪辑中心的卡片描述（`montage-describe/v1`），共用读文字的 llama-server 和它的内存准入（`ocrMemoryBytes`）。
  1. `describe_photos`：输入 3–5 张关键照片的描述符，提示词和 Schema 固定在 Worker 里（模板 `memories-photo/v1`），调用方只传图、不传提示词，和 `describe_frames` 一样。
  2. `write_title`：只读一张文字卡片（类型、日期、城市、具名人物、第 1 步的描述），模板 `memories-title/v1`，不传图。
  3. 校验与修补（G4）在 Go 里做：规则照 `ai/eval/memories_titles.py`；人名用本图库的全部具名人物匹配，包括隐藏的。能确定改法的直接改，改不了的带着违规清单重写一次，再不过就用模板标题。
- **存什么**：结果存 `story_titles(library_id, story_key, title, source ∈ {model, template}, identity, created_at)`。存之前用 `textread.MaskNumbers` 遮掉证件号一类的数字，描述原文不保留。
- **失败**：模型没装、门控挂断、超时或回答不合格，都退回模板标题（G1），故事照常展示。模板标题在 `memories/v1` 里就写好，所以页面从不等模型。
- **耗时**：Qwen3.5-4B 在实验 NAS 上读一张照片中位约 105 秒，描述一个故事的 5 张约 9 分钟，每天至多约半小时，都在空闲时做。

### 展示、行为与学习

三张按成员的表，只有本人可见，不进活动记录（L1）：

```text
story_views(account_id, library_id, story_key, shown_on, opened_at, finished_at)
story_actions(account_id, library_id, story_key, kind, asset_id, created_at)
story_preferences(account_id, library_id, scope ∈ {story, kind, person, theme}, key, decision ∈ {hidden, less}, created_at)
```

- `story_actions.kind` 是规格里的 7 种行为：出现、点开、看完、存成相册、隐藏、少推、去掉某张，外加收藏。
- 原始记录保留 400 天，由每小时的维护删除；`story_preferences` 是成员的决定，不过期。
- 学习（L2、L3）在每天那一遍里读这些表：类型系数用 Beta 分布加 Thompson 采样，内容偏好取正负例的向量平均。第一版先记录、后启用：等记录攒够一个月，再按真实数据定先验（第 8 步）。

### 权限

沿用图库 Policy（[`policy.go`](../../internal/photos/policy.go)，[ADR 0011](../adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md)）：

- 可见范围跟图库走：私有图库的回忆只有所有者看得到，共享图库的回忆所有成员都看得到。
- **返回前再过滤**：每次读故事时，用当前的 Policy、回收站、隐藏人物和成员自己的 `story_preferences` 过滤 `picks`，不信每天那一遍的结果。过滤后不足最低张数的整条不返回。
- **管理员查看模式下不返回回忆**，也不写展示记录：`viewing=` 参数下接口返回空列表。
- 别人的展示和行为不能通过列表、计数或错误信息泄漏，泄漏测试覆盖这些路径。

### 关闭与清除

照人物库的先例（[关闭与清除](photo-people.md#关闭与清除)）：

- 每个图库有一个“回忆”开关 `libraries.memories`（新迁移，默认开启）。私有图库由所有者、共享图库由管理员设置。
- 关闭时删掉这个图库的 `stories`、`story_titles`、`story_views` 和待做的 `memories/v1`、`memories-title/v1` 任务；保留 `story_preferences` 和收藏（I3）。存成的相册是普通相册，不动。
- `photo_signals` 按内容对象共用，别的图库还要用；它也只是分数，不单独清除。照片永久删除时随对象一起删。
- 重新开启时排一条 `memories/v1`，下一次空闲时算。

## 接口

在 `api/paths/photos.yaml` 和 `api/components/photos.yaml` 里加，按 [api/AGENTS.md](../../api/AGENTS.md) 生成客户端：

| 用途 | 接口 |
| --- | --- |
| 今天的回忆 | `GET /api/v1/photos/memories`：每条含故事键、类型、标题、“为什么是今天”、封面和张数；不返回分数和向量 |
| 一个回忆的照片 | `GET /api/v1/photos/memories/{storyKey}`：按时间排好的资产，已按 Policy 和成员的决定过滤 |
| 记行为 | `POST /api/v1/photos/memories/{storyKey}/actions`：`{kind, assetId?}`，只写当前成员自己的记录 |
| 存成相册 | `POST /api/v1/photos/memories/{storyKey}/album`：复用已有的相册创建，相册名默认用标题 |
| 撤销隐藏、少推 | `DELETE /api/v1/photos/memories/preferences/{id}` |
| 开关回忆 | `PATCH /api/v1/photos/libraries/{id}`（`{"memories": false}`）；图库列表带 `memories` 与 `canSetMemories` |

故事键里有日期和类型，按规格（D1）设计成重算后不变的字符串，在路径里 URL 编码。

## 界面

在现有相册界面上加，视觉与交互随实现一起做，在浏览器中核对（[相册界面规格](../specs/photo-gallery-ui.md)）：

- **AI 聚合页**（[`AIHome.tsx`](../../web/src/photos/AIHome.tsx)）最上面一行“回忆”，放在“人物与宠物”之上。
  - 每个回忆一张卡片：封面、标题、一句“为什么是今天”，例如“3 年前的今天”“去年这时候的出游”。
  - 没有回忆时整行不显示，不放占位或空状态。
- **点开**：复用 [`Slideshow.tsx`](../../web/src/photos/Slideshow.tsx) 全屏播放。播放到最后一张记“看完”。
  - 角上的菜单：存成相册、收藏、隐藏这个回忆、少推这一类、把这张从回忆里去掉。
  - 隐藏和少推之后给一个可以撤销的提示。
- **“本地 AI 设置”**（[`AISettings.tsx`](../../web/src/photos/AISettings.tsx)）：加“回忆”开关。没有权限的显示“由管理员设置”；关闭前确认会删掉已生成的回忆，保留隐藏和少推。
- **整理进度**：沿用现有的 AI 进度卡片，不单独显示回忆的进度。

## 跨进程契约与对照

几个进程接力（相册服务、Worker、Web），按[跨进程契约](../development/testing.md#跨进程契约)：

- **Go 与离线实验对照**（E3）：
  - 用 `ai/eval/memories_synth.py` 按固定种子生成几个合成图库，跑 Python 的一年模拟，把每天的故事（类型、故事键、入选照片、封面）存成样例；
  - Go 的测试读同一份样例，逐天比对；
  - 合成图库不含任何真实照片和地点，样例可以进仓库。
- **Worker 协议**：
  - `photo_signals`、`describe_photos`、`write_title` 各有一份请求和应答的样例，两边的测试都读；
  - Fake Provider 按图片哈希返回确定性的信号、描述和标题，供 Go 测试和系统测试使用。
- **隐私闸门写成 Go 的测试**：`ai/eval/memories_controls.py` 的检查（隐藏人物、回收站、截图证件、敏感画面、跨图库、标题里的隐藏人名）覆盖每日计算、读回忆接口、生成标题三条路径。

## 隐私与合规

- **本地处理**：信号、描述和标题都在无网络、读不到数据卷的 Worker 里做（ADR 0016）；每天那一遍在相册服务里做。后台生成不调用云端模型（G3）。
- **按成员隔离**：展示和行为只按成员存、只给本人看。行为不上报，上线后的七个比例只在设备上算（E4）。
- **许可**：进产品前，按[模型许可规则](../decisions/2026-10-10-model-license-rule.md)逐项确认（用户 2026-11-12 定：实验阶段只记录、不作淘汰理由）：
  - 重要性小头：权重用 CUFED 镜像训练，标注是 CC BY-NC 2.0，**不能直接进产品**，要换允许商用的数据重训，或拿到许可；
  - 敏感画面的两个分类器、MediaPipe 人脸关键点模型：许可只记录过，待核对；
  - GeoNames：CC BY 4.0，要在关于页署名。
- **未成年人**：涉及未成年人的敏感数据一律不用，测试样例也不用（公共约定）。

## 步骤

一个里程碑分几个 PR，每步一个提交；开发期只在开发机验证，部署另行确认。

| 步骤 | 内容 | 完成标准 |
| --- | --- | --- |
| 1 | 地点：坐标迁移、导入时写入、旧照片补算、GeoNames 城市表与清单 | 导入与补算的测试通过；`location_removed` 的照片不写坐标 |
| 2 | 信号：`photo_signals` 表；Go 侧的重要性、文档分、S7 向量查询；Worker 的 `photo_signals` 操作与三个模型的清单、Fake、协议样例 | 互通测试通过；真实模型测试在 Debian 13 容器中与 `ai/eval` 的数值逐张一致 |
| 3 | 每天一遍：`memories/v1` 任务与调度、三类故事、`stories` 表 | Go 与 Python 在合成图库上逐天一致；没有 Worker 时基础相册不受影响 |
| 4 | 接口与权限：四个读写接口、Policy、返回前再过滤、管理员查看模式 | 泄漏测试覆盖其他成员、查看授权、回收站与隐藏人物；隐私闸门的 Go 测试通过 |
| 5 | 界面：AI 聚合页的回忆一行、幻灯片、菜单、开关 | 本地 systemd 环境里用 Fake 走通，浏览器中核对 |
| 6 | 标题：`describe_photos`、`write_title`、G4 校验与模板退回 | 模型不可用时故事照常显示模板标题；样例上的校验结果与 `memories_titles.py` 一致 |
| 7 | 关闭与清除：`libraries.memories` 开关 | 规格“关闭回忆”场景通过 |
| 8 | 行为与学习：三张成员表、400 天保留；Beta 系数与内容偏好先只记录、不参与排序 | 成员表只有本人读得到；一个月后按真实数据定先验，再启用 |
| 9 | 人物与主题：R3、R4 两类，在有人物库和校准标签的团队图库上做主人评审 | 两类各自过闸门 ② 后再开 |
| 10 | 打包与实测：模型、小头和地名数据随 release 交付；系统测试用 Fake；实验 NAS 上量闸门 ③ | 载入模型后余 1 GiB；每天不含模型 ≤ 5 分钟 |

第 1、2 步互不依赖，可以并行；第 3 步要它们两个。第 6 步只依赖第 3 步。

## 要拍板的事

- **第一版的范围**：只上那年今日、事件、出游，人物和主题等评审过再开。
- **入口**：只在 AI 聚合页，不做推送。推送通道、墨水屏和桌宠要不要接回忆，等这些出口有需求时再定。
- **敏感画面**：三路过滤要加两个新的分类器模型，Worker 多占一些内存，模型许可也要核对。只用向量查询一路，召回明显不够（抽查 AUC 0.52）。
- **重要性小头的重训数据**：CUFED 的标注只允许非商用。可以换允许商用的相册数据重训，或者第一版不用重要性。不用重要性时选片会差多少，离线实验里没有量过，要先补测。
- **每天几点算**：凌晨 4 点后的第一次空闲。家里 NAS 夜里多半空闲，但有人整晚看视频时，当天可能就没有新的回忆。

## 风险

- **Go 和 Python 两套实现可能慢慢分叉**：样例对照只覆盖合成图库，真实图库上的差异要靠实验 NAS 上的抽查。
- **标题的模型耗时长**：一个故事约 9 分钟，空闲时间少的设备上多半只能用模板标题。
- **人物和主题还没有真实评审**：第一版先不开，但规格和接口都按五类设计，开的时候不用改接口。
- **新加两个分类器和关键点模型**：Worker 的模型越来越多，加载顺序和内存准入要随之核对（[资源策略](photo-objects.md#资源策略)）。

## 关联

- 规格：[相册回忆](../specs/photo-memories.md)、[相册](../specs/photo-library.md)、[相册界面](../specs/photo-gallery-ui.md)
- 实施方案：[相册本地 AI](photo-ai.md)、[人物与宠物](photo-people.md)、[物体检测](photo-objects.md)、[文字识别](photo-ocr.md)
- 研究：[离线实验报告](../research/photo-memories-offline-experiment.md)、[团队图库主人评审分析](../research/photo-memories-owner-review-2026-12.md)、[重要性小头](../research/photo-importance-head.md)
- ADR：[0011 相册服务身份](../adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md)、[0016 AI 随系统内置安装](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)、[0028 可重建的向量索引](../adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md)、[0034 发布与回滚（迁移带 Down，决定 1）](../adr/0034-release-as-signed-debian-packages-and-update-devices-with-sysupdate.md)
- 决定：[AI 用空闲算力](../decisions/2026-10-13-ai-uses-idle-capacity.md)、[AI 内存余量](../decisions/2026-10-28-ai-memory-headroom.md)、[模型许可规则](../decisions/2026-10-10-model-license-rule.md)
- 离线实验代码：[`memories_pipeline.py`](../../ai/eval/memories_pipeline.py)、[`memories_controls.py`](../../ai/eval/memories_controls.py)、[`memories_titles.py`](../../ai/eval/memories_titles.py)、[`memories_synth.py`](../../ai/eval/memories_synth.py)

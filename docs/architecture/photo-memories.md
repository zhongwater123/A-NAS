# 相册回忆实施方案

状态：draft（范围与五项决定 2026-12-11 由用户定下，见“已定的决定”；离线实验已过隐私闸门和“推得对”闸门，实验 NAS 实测待做；第 1–10 步已在相册服务里实现，第 11 步的主人评审等合入后在实验 NAS 上做，第 12 步的打包与系统测试已做、闸门 ③ 等合入后在实验 NAS 上量）
更新时间：2026-12-22

本文把[回忆规格](../specs/photo-memories.md)落到现有的相册服务、AI Worker 和 Web 相册上：存什么、谁来算、什么时候算、接口和界面长什么样、分几步做。产品行为以规格为准，规则的来历与数字见[离线实验报告](../research/photo-memories-offline-experiment.md)。方案尽量复用已有的东西：持久任务表与[三类工作的门控](photo-ai.md#门控与三类工作)、Worker 的单连接协议、剪辑中心的关键帧描述（[任务与调度](photo-ai.md#任务与调度)）、人物库的开关与清除（[人物与宠物](photo-people.md#关闭与清除)）、AI 聚合页与幻灯片。

## 目标与范围

第一版完成后，成员可以：

- 在 AI 聚合页最上面看到今天的 0–3 个回忆，每个是一张封面、一个标题和一句“为什么是今天”；没有回忆的日子这一行不显示；
- 点开后全屏按时间播放入选照片，可以存成相册、收藏、隐藏这个回忆、少推这一类、把某张照片从回忆里去掉；
- 在“本地 AI 设置”里按图库关闭回忆；
- 在推送、客厅的墨水屏和桌宠上看到回忆，按各自的规则（见“出口”）；
- 在家庭中心的宝宝频道看到宝宝的月龄回忆。

第一版五类故事都做：**那年今日、事件、出游、人物与宠物、主题**，外加家庭中心的**宝宝月龄**（R7）。前三类做过团队图库的主人评审，按答案修正规则后的估算过了闸门 ②，正式验收还没做（[主人评审分析](../research/photo-memories-owner-review-2026-12.md#修正后的估算)）；人物与宠物、主题要在实现后补同样的评审，每类各自过闸门 ② 才默认打开，宝宝月龄先不评（[第 11 步](#第-11-步主人评审)）。在那之前产品里这三类都关着（[`memories.Product`](../../internal/photos/memories/daily.go) 的 `PeopleAndThemes` 和 `BabyMonths`，2026-12-14 对齐）。评审和试用靠每个图库的“试用未评审的回忆”开关（`libraries.memory_trial`，迁移 33，[`memorytrial.go`](../../internal/photos/memorytrial.go)），默认关：私有图库的主人、共享图库的管理员在本地 AI 设置里打开后，这个图库的人物与宠物、主题回忆照常挑选和显示；共享图库的开关同时管宝宝月龄。

不在第一版，与规格的非目标一致：视频进故事、自动成片、助手读回忆、跨图库的故事、“很久没出现的人”。

## 和现有代码的差距

| 需要 | 现在有什么 | 怎么补 |
| --- | --- | --- |
| 照片的拍摄地点（出游、标题的城市） | Catalog 不存 GPS，读照片详情时从 EXIF 现解析（[`photometadata.go`](../../internal/photos/photometadata.go)） | 新迁移给 `objects` 加坐标，导入时写，旧照片补算；城市查询见“地点” |
| 每天算一遍 | 只有空闲时领任务的持久队列，没有定时任务 | 每个图库一条 `memories/v1` 任务，用 `not_before` 排到下一天 |
| 重要性、文档分、敏感分、连拍、清晰度、闭眼 | 只有向量、检测、人脸、文字 | 向量上的分数在 Go 里算；要读画面的在 Worker 里加一个操作 |
| 照片描述和标题 | 只有剪辑中心的卡片描述 `describe_frames` | 照它加 `describe_photos` 与 `write_title` |
| 成员各自的隐藏、少推、收藏、展示记录 | 没有按成员、只有本人可见的行为存储；活动记录是给管理员看的 | 新建三张表，不进 `audit_events` |
| 推送 | 站内通知（`notifications` 表、[`NotificationCenter.tsx`](../../web/src/desktop/NotificationCenter.tsx)）归产品服务，别的服务没有写入的入口；剪辑中心、家庭中心各自出提醒，由桌面轮询（[`MontageNotices.tsx`](../../web/src/montage/MontageNotices.tsx)） | 相册自己出“回忆提醒”，桌面轮询，规则见“出口” |
| 墨水屏、桌宠 | 墨水屏是 1 位黑白：[`draw.go`](../../internal/eink/draw.go) 的 `Pack` 按 0x80 取阈值，没有抖动，也没有红色；第二批规格不放照片；屏凭设备令牌取内容，读不到相册服务。桌宠只在浏览器里 | 第一批出接口和公共屏开关；第二批加了照片的抖动（[`memory.go`](../../internal/eink/memory.go)）、墨水屏的“回忆”岗位和家庭服务读公共屏回忆的路（[ADR 0043](../adr/0043-let-the-eink-screens-read-public-memories-through-the-family-service.md)），桌宠点一下说起今天的回忆（见“出口”） |
| 宝宝月龄 | 宝宝档案与出生日在家庭中心（[ADR 0029](../adr/0029-keep-the-baby-as-a-profile-and-channel-photos-in-the-shared-library.md)），相册服务不知道哪张照片是哪个宝宝 | 家庭中心算月龄与日子，相册服务加一个选片接口 |

## 处理流程

```
导入 ─→ 缩略图 ─→ 向量 / 检测 / 人脸（已有）
                    └─→ 回忆信号 memories-signals/v1（新）
每天凌晨 4 点后 ─→ 每个图库一遍 memories/v1：召回 → 过滤 → 排序 → 多样性 → 写 stories 和标题用的事实
相册空闲时 ─→ 要展示的故事 ─→ memories-title/v1：描述 3 张 → 写标题 → 校验（Worker）→ 再查人名和号码（相册服务）
成员打开 AI 聚合页 ─→ 读 stories ─→ 按 Policy 和成员的决定再过滤 ─→ 展示，记一次展示
```

### 地点

- Catalog 第 26 步给 `objects` 加 `latitude`、`longitude`（EXIF 原值）和 `location_read`。导入时顺手写入；之前导入的照片由每小时的维护补读 EXIF 头，每次 2,000 张，不需要 Worker（[`location.go`](../../internal/photos/location.go)）。没定位的相机写的 0/0、越界和 NaN 都不算坐标；手机抹掉位置的照片（`location_removed`）自然也没有坐标。
- 城市不存进 Catalog，用的时候查：[`internal/photos/places`](../../internal/photos/places/places.go) 在 50 km 内找最近的 GeoNames 地点，城区的片区归到所属城市，给出出游按哪个城市计数和中文名。规则和离线实验一模一样，因为表就是用离线实验的代码生成的：[`memories_places_export.py`](../../ai/eval/memories_places_export.py) 把 cities1000 的 17 万个地点逐个算好（压缩后约 3.5 MB），Go 只查表。两边的测试读同一份虚构地点的样例。
- 地名表随 release 交付、设备不联网，走 [ADR 0016](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md) 的内容包（[第 12 步](#第-12-步打包与实测)）。常住城市也靠它定，所以没有地名表时没有出游，其他四类照常。
- 规格“不由 AI 推断精确位置”（[相册规格](../specs/photo-library.md)）不受影响：坐标只来自 EXIF，城市是查表。GeoNames 是 CC BY 4.0，在关于页署名。

### 回忆信号（`memories-signals/v1`）

每张照片只算一次、以内容对象为键（副本共用，同 `embeddings`），放进一张通用信号表：

```text
photo_signals(object_id, derivation, model, values, created_at)
```

`values` 是一段 JSON，缺的项是 null，不是 0（规格 D2）。分两部分算：

- **在相册服务里算**，只用已存的图像向量，不需要 Worker（[`memorysignals.go`](../../internal/photos/memorysignals.go)）：
  - 重要性：线性小头，768 个权重加一个偏置；
  - 文档分（S3）、美学分（S6）和敏感画面的向量查询（S7 的第一路）：和文字查询向量的最高余弦，查询向量照 AI 聚合的做法缓存在 `query_vectors`；
  - 权重、短语和 S3、S7 的硬线由 [`memories_signals_export.py`](../../ai/eval/memories_signals_export.py) 从离线实验的定义导出，编进程序（[`internal/photos/memories`](../../internal/photos/memories/memories.go)）；两边的测试读同一份样例；
  - 每小时的维护给还没有分数的向量补算，每次 10,000 张；向量模型换了就重算。
- **在 Worker 里算**：操作 `photo_signals`（[`signals.py`](../../ai/anas_ai/signals.py)），任务 `memories-pixels/v1`。输入是物体检测的 1600 px 输入，和同一原图的检测、人脸任务共用一次渲染；人脸任务还在排队时信号任务等它，好用它的人脸框。返回：
  - 清晰度：拉普拉斯方差，4×4 分块里最高的一块，以及 64 px 以上人脸框里最高的一块；
  - 曝光：平均亮度、过白和欠曝的占比；
  - 构图哈希：64 位 pHash，算法同 imagehash；
  - 敏感画面的两个分类器分数（S7 的第二、三路）：Marqo 384 px 与 Falconsai 224 px 导出成 ONNX，预处理同离线实验，导出脚本 [`memories_nsfw_export.py`](../../ai/eval/memories_nsfw_export.py) 逐张核对 ONNX 与 PyTorch 的输出；
  - 每张人脸的眨眼系数（S4）：MediaPipe 人脸关键点模型在人脸框外扩 25% 的裁图上给出 eyeBlinkLeft、eyeBlinkRight，取较小的那个。离线实验只定了口径，这里是第一次实现，阈值 0.5 还没在家庭照片上核对。
  - 模型清单：[`nsfw-marqo-384`](../../deploy/models/nsfw-marqo-384.json)、[`nsfw-falconsai-224`](../../deploy/models/nsfw-falconsai-224.json)、[`mediapipe-face-landmarker`](../../deploy/models/mediapipe-face-landmarker.json)。导出后 ONNX 与 PyTorch 的 P(nsfw) 最大相差 4×10⁻⁷。在 Worker 的运行环境里实测，每张照片的内存峰值增量：Marqo 约 84 MB，Falconsai 约 536 MB，关键点模型约 84 MB；清单各加约 5% 后取整到 16 MiB。关键点模型是在没有人脸的图上测的，真实人脸上的眨眼系数还没核对。三个模型随 release 交付，Worker 单元加载它们（[第 12 步](#第-12-步打包与实测)）；文件还没传到模型仓库。
  - 清晰度和曝光只用 NumPy 和 Pillow，Worker 单元以 `--signals` 打开；两个分类器和关键点模型各自可缺，缺的项是 null。测试核对 Worker 的清晰度、曝光与离线实验逐项相等。
  - 信号模型换了（随 release），所有照片按新模型重算，旧行留到新行写入。人物库没开的图库没有人脸框，也就没有眨眼系数。
- 连拍堆（S2）不是单张照片的属性，在每天那一遍里按时间和向量现算（见下节）。
- 新增的两个分类器和人脸关键点模型都要进模型清单，`memoryBytes` 写进清单，由门控在加载前核对（[资源策略](photo-objects.md#资源策略)）。三个模型的许可都只记录过，见“隐私与合规”。

### 每天一遍（`memories/v1`）

- **在哪算**：全在相册服务（Go）里算（D3，[ADR 0044](../adr/0044-store-memories-per-library-and-member-and-choose-them-in-the-photo-service.md)）。Worker 不知道照片属于谁，也不该知道。规则在 [`internal/photos/memories`](../../internal/photos/memories)（纯函数，不读库），读库和存结果在 [`memorystories.go`](../../internal/photos/memorystories.go)。
- **怎么排**：相册服务每 10 分钟看一次，图库所在时区（NAS 的时区）凌晨 4 点到中午之间，给今天还没算过的图库各算一遍；算完记进 `memory_runs`，当天不再算。
  - 持久任务表按内容对象建（外键指向 `objects`），图库级的每天一遍不放进去，改用 `memory_runs` 记“哪天算过”。
  - 不用模型，开销小，所以不等空闲：每个图库开始前问一次门控（压力和内存，同成员在等的工作），不让就等下一次。这样有人整晚用 NAS 的日子也有新回忆。只有标题等空闲（见“标题”）。
  - 中午前还没算成（设备一直满负荷），就沿用上一批故事；过了中午不补算，第二天直接算第二天的。
  - 有新照片不触发重算：故事都按拍摄日期锚定，当天新拍的照片要到周年才进回忆。
- **读什么**：
  - 全库读拍摄时间（换成 NAS 时区的钟点）、宽高、坐标、两部分信号、人脸和人物归属、AI 聚合的主题标签和成员的撤销；
  - 向量不常驻内存（[ADR 0028](../adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md)）：连拍堆只读 30 秒内有邻居的那几串，选片一次只读一个故事的照片，用完就丢；主题标签走 AI 聚合同一条阈值查询。
- **先排除**：回收站、视频；S3（截图文件名、PNG、没有拍摄时间的竖长图，文档分 ≥ 0.72）；S7（向量查询 ≥ 0.6723，或任一分类器 ≥ 0.5）；含被隐藏人物的照片整张不进。人物库关着的图库不读人脸，也就没有人物故事和眨眼。
- **算什么**：照离线实验的 `memories_pipeline.run_user`（一天），规则以规格为准：
  - 召回：那年今日按 1.5 小时切段取最好的一段，事件按 6 小时切段，出游按常住城市（地名表由 `Options.Places` 提供，随 release 交付；没有地名表时没有出游）；人物读人物库（只取具名、未隐藏、至少 20 张的），主题读 AI 聚合里已校准的 10 个标签；
  - 人物与主题离线实验只写了召回，这里第一次接进每天的流程：时机固定 0.5；人物故事的封面要有主角的脸；“逐年”不单独按年配额，靠 V1 的时间分桶在各年之间铺开；
  - 过滤：连拍归堆，只留分最高的一张；
  - 排序：K1 到 K4，封面 K5（不闭眼、长宽比 1:2 到 2:1、清晰度不低于图库中位数）；
  - 多样性：V1 选片（含近似重复的三条硬线），V2 每天最多 3 个、按类型冷却，R6 当天去重、跨天去重和 7 天内共用照片。
- **写什么**：

  ```text
  stories(library_id, day, story_key, kind, shown, anchor_date, picks, cover_asset_id, score, content, candidates, created_at)
  memory_runs(library_id, day, stories, finished_at)
  ```

  `picks` 是按时间排好的资产 ID 列表（JSON）。故事和入选照片按图库存，共享图库全家同一份（D2）。故事是派生数据，随时可以删掉重算，不进必备备份。
  - `shown = 1` 是当天选中的故事；`shown = 0` 是 R6 里因为和选中故事重复而一起进冷却的故事，只记键。
  - 冷却和跨天去重读前 400 天的 `stories`。第 8 步有了成员各自的展示记录后，改读 `story_views`。
  - 写入在一个事务里完成：先删当天旧的和 400 天以前的，再写新的。同一天重算两次，故事键不变（规格“边界与失败”）。
- **对照**：[`memories_daily_export.py`](../../ai/eval/memories_daily_export.py) 用合成图库（虚构的家和地点）跑离线流水线，写出共同样例；Go 测试逐项核对连拍堆、出游、常驻故事，以及一年里每天展示的故事（五类都有），按需读向量时结果也一样。
- **开销**：
  - 开发机上限制成 8 个逻辑核，合成图库 10 万张每天 39 秒 CPU、峰值 634 MiB；公开数据 4.7 万张约 4 秒。门槛是 5 分钟（[离线实验报告](../research/photo-memories-offline-experiment.md)）。
  - Go 实现预计不会更慢。实验 NAS 上的实测是第 12 步的验收条件：每次跑完，相册服务的日志 `photo memories chosen` 记下跑了几个图库、用了多少秒和多少 CPU 秒（[第 12 步](#第-12-步打包与实测)）。

### 标题（`memories-title/v1`）

- **什么时候做**：只给当天要展示的故事做，每天每个图库最多 3 个。在相册空闲时做（门控和照片的后台工作一样），排在剪辑中心之后、照片积压之前，因为成员早上就要看到。一轮只做一个故事。
- **写什么**：每天那一遍选出故事时，顺手把标题能用的事实存进 `stories.facts`（[`titlefacts.go`](../../internal/photos/memories/titlefacts.go)），照离线实验第 5 步的卡片（`memories_generate.facts_for`）：
  - 类型、起止时间（照片的本地钟点）、张数、各城市的张数、有定位的张数、常住城市；
  - 人物按 ID 存：具名、未隐藏、在几张入选照片里；人物故事的主角、主题故事的标签也按 ID 存，写标题时再换成名字，改名或后来隐藏的人不会写进去；
  - 出游另有目的地（按天数，只取有中文名的，最多 3 个，主目的地没有中文名时一个都不写）、天数、国家、第几次到主目的地；
  - 3 张关键照片：封面在前，其余按入选顺序，各带拍摄时间、地名和坐标。
  - 同时把图库照片里出现过的中文地名存进 `memory_runs.places`，标题里出现卡片以外的地名时据此拦下。
- **怎么做**：照剪辑中心的卡片描述，共用读文字的 llama-server 和它的内存准入（`ocrMemoryBytes`），在读文字阶段运行。
  1. `describe_photos`：Worker 读 3 张关键照片的网格缩略图（512 px，相册已有的；离线实验是现做的 512 px、质量 90），各写一句描述（模板 `memories-photo/v1`）。描述里猜人在想什么的，换“只写看得见的”提示词再问一次。
  2. `write_title`：Worker 读事实卡片和描述，写主线、标题、副标题和故事线，模板 `memories-title/v1`，不传图。
  3. 校验与修补（G4）也在 Worker 里：规则是 [`ai/eval/memories_titles.py`](../../ai/eval/memories_titles.py) 原样复制进 [`anas_ai/titles.py`](../../ai/anas_ai/titles.py)，只去掉命令行、盲评表和它自己的模型客户端；测试逐个比对两边的函数和常量，有一处不同就失败。能确定改法的直接改，改不了的带着违规清单重写一次，再不过就返回模板。
  4. 相册服务再查一遍和隐私有关的几条（[`memorytitles.go`](../../internal/photos/memorytitles.go)）：不超过 16 个字宽；不含 `textread` 会遮掉的号码；不含本图库任何人物的名字，除非卡片给了这个名字（隐藏的人也查，Worker 拿不到隐藏的人名）。不过就用模板标题。
- **G4 为什么放在 Worker**：用户 2026-12-14 定。规则有 1,500 多行、几十条正则，是按主人评审一轮轮调出来的；在 Go 里重写一遍要两三天，以后两份规则要一起改。复制一份并逐项比对，和离线实验天然一致。Worker 仍然只算不存，隐私相关的检查由相册服务做（[不变量](OVERVIEW.md#不变量)）。
- **存什么**：`story_titles(library_id, story_key, facts, title, source ∈ {model, template}, identity, people, error, created_at)`。`facts` 是写标题时的事实，同一个故事改天用别的照片重选时重写；`identity` 是读文字模型和两个模板，模型换了也重写；`people` 是标题里写到的人物 ID；模板标题只记原因（`error`），不存文字。描述原文不保留。
- **读的时候**：故事的事实和标题对得上，标题写到的人都还在、名字没改、没被图库或成员隐藏、图库的人物库还开着，才显示模型的标题；否则显示模板。
- **失败**：模型没装或换了，标题等下一轮；成员在用相册时挂断，下次空闲再做。Worker 拒绝请求、回答不合格、缩略图缺失或关键照片已删，都留模板。Worker 出别的错时重试，同一个故事 3 次不成就留模板（次数只记在内存里，服务重启后重来）。模板标题在 `memories/v1` 里就写好，所以页面从不等模型。
- **还没做**：离线实验后来加的 G5（拿写好的标题逐张回看照片、没把握的改成泛称）没有接进来；副标题和故事线 Worker 写了但不存，界面也还不用。
- **耗时**：Qwen3.5-4B 在实验 NAS 上读一张照片中位约 105 秒，3 张约 5 分钟，加上写标题，一个故事约 6 分钟，每天至多约 20 分钟。

### 出口

一个回忆从故事表到成员眼前，不论走哪个出口，都经过同一个出口函数（[`memoryexit.go`](../../internal/photos/memoryexit.go) 的 `exit`）：先按“权限”一节再过滤（Policy、回收站、隐藏人物、成员的决定），再按出口自己的规则过滤。这就是离线实验 `memories_controls.gate` 的做法；Go 的隐私闸门（[`memorygate_test.go`](../../internal/photos/memorygate_test.go)）每天把六个出口都走一遍，墨水屏另按屏真正拿到的那段（不经成员）每小时核对一次，一年零违反。

| 出口 | 放什么 | 出口自己的规则 | 第几批 |
| --- | --- | --- | --- |
| AI 聚合页 | 今天的 0–3 个回忆 | 见“界面” | 第一批 |
| 推送（回忆提醒） | 当天分最高、能推的一个回忆：桌面右上角一条提醒，写标题、张数和为什么是今天，点开在相册里播放 | 只在 09:00–21:00；每人任意 7 天至多 2 条，两条至少隔 3 天；只推那年今日、事件和出游（人物故事不推，关系可能已经变了；主题不推）；成员可以关掉自己的回忆提醒 | 第一批 |
| 墨水屏 | 墨水屏的新岗位“回忆”：左边一张抖成黑白的封面，右边标题、为什么是今天和张数（[墨水屏第二批规格](../specs/eink-screens-second-batch.md#回忆)） | 只放图库主人同意上公共屏的图库；不放人物故事；按全家每位成员的决定过滤（谁隐藏的回忆、去掉的照片都不上）；早上 5–10 点去掉有人脸的照片，封面换成没有人脸的一张，全是人脸就不放；几个图库都开时放分最高的一段 | 第二批（已做） |
| 桌宠 | 点桌宠时，没有更要紧的事就说起今天的回忆（“今天的回忆：标题”，家里共用的本机屏幕上不说标题），并在相册里按公共屏的规则播放 | 同墨水屏（桌宠也在公共空间），列表和播放都带 `surface=companion`；每台设备每段回忆每天只说一次，和回忆提醒共用这条记录，谁先说了另一个就不说，桌面上已有的提醒随即收起 | 第二批（已做） |
| 短片 | 不自动生成；成员在幻灯片里点“做成短片”时交给剪辑中心 | 至少 6 张；接口 `surface=video` 已有 | 等剪辑中心收照片：它的项目授权现在只收视频；在那之前幻灯片里不放“做成短片” |
| 年度回顾 | 一年里展示过的回忆，每个一次，按展示的先后 | 按现在的决定和照片过滤：被隐藏的、照片删到不足的不进 | 第一批 |

- **提醒由相册自己出**：相册服务决定今天提醒谁、提醒哪个，桌面每 10 分钟问一次（[`MemoryNotice.tsx`](../../web/src/photos/MemoryNotice.tsx)），和剪辑中心、家庭中心的提醒一样。当天第一次问到的那个记进 `memory_reminders`（每人每天一条），后面一天都返回它，配额只算一次。提醒的回忆后来被隐藏时，当天不再提醒。不用产品服务的站内通知：那边没有给别的服务写通知的入口，接进去要动账号服务。
- **成员自己的开关**：`memory_settings.reminders`，默认开；在回忆的菜单（“不要回忆提醒”）和本地 AI 设置里关。
- **公共屏开关**：`libraries.public_screens`，默认关；私有图库由主人、共享图库由管理员在本地 AI 设置里打开，打开前说明谁看得到。关掉不用删什么：公共屏上的内容每次现取。
- **试用开关**：`libraries.memory_trial`，默认关，谁能开同上；打开后这个图库挑人物与宠物、主题回忆，共享图库还挑宝宝月龄。开关前不确认：两个方向都不删东西。
- **早上的人脸**看 `occurrences` 里的人脸（不算猫狗）；“权限”一节的那些过滤照常先做。
- **墨水屏怎么拿到回忆**：屏只认家庭服务（[ADR 0042](../adr/0042-let-eink-screens-read-their-picture-with-device-tokens-the-family-service-keeps.md)），屏背后也没有成员。相册在 Policy 里加了一种调用者“公共屏”：只看打开了公共屏的图库、只看照片、什么都不能改，也不算成员（[`policy.go`](../../internal/photos/policy.go)）。家庭服务向相册主套接字上不要会话的 `GET /internal/photos/screen-memory` 要当天上屏的一段（标题、理由、张数和封面的缩略图），这条路径只回答家庭服务的进程（对端 UID），浏览器到不了（[ADR 0043](../adr/0043-let-the-eink-screens-read-public-memories-through-the-family-service.md)）。家庭服务把缩略图裁成方形、按 Floyd–Steinberg 抖成黑白，不保存。
- **桌宠**：桌宠每 30 分钟和页面重新可见时问一次 `surface=companion` 的今天的回忆（[`memory.ts`](../../web/src/companion/memory.ts)），被点时按“第一次说的设备问题 → 等你确认 → 新结果 → 进行中的一轮 → 出错 → 今天的回忆 → 再说一遍设备问题 → 打开对话”的顺序回答；打开的回忆在相册里也按 `surface=companion` 读，早上的人脸、别人隐藏的照片不会因为打开而出现。
- **短片**：等剪辑中心的项目授权能收照片再接（2026-12-14 定，见“已定的决定”）。接口 `surface=video` 和至少 6 张的规则已在出口函数里，隐私闸门照常核对。

### 宝宝月龄（R7）

- **评审前关着**：宝宝月龄还没过主人评审，暂时也不评（[第 11 步](#第-11-步主人评审)），产品里关着（`memories.Product.BabyMonths`），只有共享图库打开了“试用未评审的回忆”才选。没打开，或者共享图库关了回忆，选片接口回答“关着”（`off`），家庭中心什么都不存、下次读时再问，所以一打开，下一次打开宝宝频道就能看到。已经存下的回忆，每次读时先问一下还开没开（不带照片调用选片接口，只回答开没开，不挑片），关掉后下一次读就不显示，再打开又回来，不用重挑；宝宝频道和 AI 聚合页在关着时都不出现。下面写的是打开以后的样子。
- **日子**：家庭中心按宝宝档案的出生日算（[`memories.go`](../../internal/family/memories.go)）：满月、一岁前每个整月（2 到 11 个月）、百天（出生后第 99 天）、周岁和以后的生日。每个日子对应一段时间：满月是出生后的第一个月，第 N 个月是出生后第 N−1 个月到第 N 个月，百天是出生到百天，周岁是第一年，N 岁生日是 N−1 岁到 N 岁这一年。月底出生的，没有那一天的月份按月末算。
- **什么时候选**：日子当天起 7 天内，第一个打开的家人触发选片。结果存进 `family.db` 的 `baby_memories`（宝宝、日子键、选中的照片和封面），以后谁看都用这一份。出生日改了，日子跟着变，重新选。没选出来（不到 3 张）的一小时后再试。
- **怎么选**：家庭中心把宝宝频道里这段时间前后各一天内拍的照片（相册记录里的，不含视频，最多 5000 张）交给相册服务的内部接口 `POST /internal/photos/memories/select`，带读者的会话。相册服务只看读者看得到的共享图库照片，按拍摄时间（墙上时间）筛到这段时间里，用每天那一遍的过滤（截图、回收站、敏感画面等）和打分、选片（K1、S2、V1、K5）挑，返回资产 ID 和封面；不到 3 张就没有（[`memoryspan.go`](../../internal/photos/memoryspan.go)）。这个接口和 `LookupPath` 一样在 `/api/v1` 之外，浏览器到不了，也不进 OpenAPI。共享图库关了回忆或者没有试用，就不选，见上一条。
- **谁看得到**：只给家人（2026-12-14 定）。`GET /api/v1/family/memories` 只回答家庭成员，并按读者再过一遍 `Lookup`：读者看不到的照片去掉，剩下不到 3 张就不给。宝宝频道在右栏显示这个宝宝最近 7 天里最新的一段；AI 聚合页只在当天显示，排在相册自己的回忆前面。没加入家庭中心的账号既看不到回忆，也看不到宝宝的名字，网页也不发这个请求。
- **键**：`baby:<宝宝 ID>:<日子键>`，日子键如 `month-3`、`day-100`、`year-1`、`birthday-2`；不会和相册回忆的键相撞。
- **不做的**：成员对回忆的决定（喜欢、隐藏、少推、去掉某张）不作用于宝宝月龄，幻灯片里没有这个菜单；同一天宝宝月龄和相册回忆选到同样的照片时不去重；不进推送、墨水屏和桌宠。
- 相册服务只做选片，不知道宝宝是谁；家庭中心不读照片内容，两边的边界与 ADR 0029 一致。

### 展示、行为与学习

三张按成员的表，只有本人可见，不进活动记录（L1）：

```text
story_views(account_id, library_id, story_key, day, shown_at, opened_at, finished_at)
story_actions(id, account_id, library_id, story_key, kind, asset_id, created_at)
story_preferences(id, account_id, library_id, scope ∈ {story, kind, person, theme, asset}, key, decision ∈ {hidden, less}, created_at)
```

- 三张表在第 4 步随接口建好（迁移 29）：返回前的过滤要读成员的决定，记行为的接口要有地方写。第 8 步只做学习。
- `story_actions.kind` 是规格里的 7 种行为：出现（`shown`）、点开（`open`）、看完（`finish`）、存成相册（`album`）、隐藏（`hide`）、少推（`less`）、去掉某张（`remove`），外加收藏（`favorite`）。
- 隐藏、少推、去掉某张同时写一条 `story_preferences`：隐藏是这个故事，少推是这一类，去掉某张记成 `asset` 范围，这张照片不再进这个成员的任何回忆。接口把这条决定返回给界面，用来撤销。
- 原始记录保留 400 天，由每小时的维护删除；`story_preferences` 是成员的决定，不过期。
- 学习（L2、L3）在每天那一遍里读这些表，见下一节。

### 学习

第 8 步做好，**产品里默认关**（`memories.Product.Learn`）：行为照常记录，攒够一个月真实行为、定好先验和下面的权重后，再改这一行打开（用户 2026-12-14 定）。代码在 [`learn.go`](../../internal/photos/memories/learn.go) 和 [`memorylearn.go`](../../internal/photos/memorylearn.go)。

- **按图库学**：故事按图库算、共享图库全家一份（D2），所以学习也按图库：共享图库把全家成员的行为合在一起，私有图库就是主人自己（用户 2026-12-14 定）。每天那一遍在相册服务里读这些表，学到的只用来排这个图库的故事、给它的照片打分，不存、不经接口返回，别的成员读不到任何一位成员的记录。
- **类型系数（L2）**：每种故事类型、每个具名人物、每个主题各是一条臂。只读今天以前的记录，每位成员对每个故事记一次：
  - 点开 +1、看完 +1、收藏或存成相册 +2 记成功；
  - 出现了没点开 +0.5、隐藏 +3 记失败；少推只给类型这条臂 +3 失败。
  - 先验 Beta(5, 5)：十次观察的分量，一两天的行为带不动结果。
  - 每条臂按“图库、日期、臂”定种子抽一次样，同一天重算结果不变；故事的系数是 0.5 加各臂样本的平均，落在 0.5–1.5。
  - 系数只乘在排序用的分上；质量线只看内容分，系数再高也放不进线下的故事。
- **内容偏好（L3）**：收藏、存成相册的故事里的入选照片是正例，从故事里去掉的、入选后进了回收站的是负例。
  - 正例不满 20 张不启用；满 60 张用球面 k-means 分成至多 3 个兴趣中心（从第一张起最远点取初值，结果确定）。
  - 每张照片的反馈值 = 离最近兴趣中心的余弦 − 离负例均值的余弦，再按 K1 的做法在图库内换成百分位；没有向量的照片取中性值。
  - 要给全库照片打分，启用后每天那一遍按 500 张一批读全库的向量，算完就丢，不常驻内存。
- **测试**：Beta 抽样的均值和方差、系数的范围和稳定、少量观察带不动、少推只压类型；学习只调顺序、线下的故事放不进来（把系数挪进质量线的判断，测试会失败）；两位成员的行为合在一起、别的图库的不算、今天的不算；去掉和进回收站的照片成为负例。

### 权限

沿用图库 Policy（[`policy.go`](../../internal/photos/policy.go)，[ADR 0011](../adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md)）：

- 可见范围跟图库走：私有图库的回忆只有所有者看得到，共享图库的回忆所有成员都看得到。
- **返回前再过滤**：每次读故事时，用当前的 Policy、回收站、隐藏人物和成员自己的 `story_preferences` 过滤 `picks`，不信每天那一遍的结果（[`memoryread.go`](../../internal/photos/memoryread.go)）。
  - 整条不返回：成员隐藏了这个故事、这一类、故事里的人物或主题；人物故事的主角被隐藏，或图库关了人物库。
  - 去掉照片：含被隐藏人物的、进了回收站的、成员去掉的，以及选出以后才查出是文档、截图类或敏感画面的（信号可能晚于每天那一遍到达）。
  - 过滤后的张数不足这一类的最低张数（那年今日 3 张，其他 6 张；每天那一遍本来就选得更少时，以它选的张数为准，至少 3 张），整条不返回。封面被去掉时换成第一张。
- **管理员查看模式下不返回回忆**，也不写展示记录：`viewing=` 参数下接口返回空列表；只通过查看授权看得到的图库，打开回忆和记行为都按不存在处理。成员的 AI 助手和短片中心的项目授权也读不到回忆。
- 标题写不出或不合格时用模板（例如“2 年前的今天”“小明这些年”）。模型的标题写到的人后来被隐藏（图库或成员），也退回模板（见“标题”）。
- 别人的展示和行为不能通过列表、计数或错误信息泄漏，泄漏测试覆盖这些路径。

### 关闭与清除

照人物库的先例（[关闭与清除](photo-people.md#关闭与清除)）：

- 每个图库有一个“回忆”开关 `libraries.memories`（新迁移，默认开启）。私有图库由所有者、共享图库由管理员设置。
- 关闭时删掉这个图库的 `stories`、`story_titles`、运行记录和展示记录：`story_views`，以及 `story_actions` 里的出现、点开、看完（标题只给已选出的故事写，故事删了就没有待写的标题）。保留 `story_preferences`（隐藏、少推、去掉某张）和 `story_actions` 里的收藏、存成相册、隐藏、少推、去掉某张（I3）：前者是成员的决定，后者是第 8 步学习的正负例。存成的相册是普通相册，不动。
- 每天那一遍是在开关之外算的：关闭时正在算的那一遍，写入前在同一个事务里再看一次开关，已关闭就丢掉结果。
- `photo_signals` 按内容对象共用，别的图库还要用；它也只是分数，不单独清除。照片永久删除时随对象一起删。
- 重新开启时不用另排任务：运行记录已删，每天那一遍下一次检查（每 10 分钟）就补上当天的回忆。没有运行记录的图库（新图库、刚重新开启的）中午以后也算，因为它没有已经给成员看过的故事要保持不变；凌晨 4 点以前仍不算，那时新的一天还没开始。

## 接口

在 `api/paths/photos.yaml` 和 `api/components/photos.yaml` 里加，按 [api/AGENTS.md](../../api/AGENTS.md) 生成客户端：

| 用途 | 接口 |
| --- | --- |
| 今天的回忆 | `GET /api/v1/photos/memories`：每条含图库、故事键、类型、标题、“为什么是今天”、封面和张数；不返回分数和向量 |
| 一个回忆的照片 | `GET /api/v1/photos/libraries/{libraryId}/memories/{storyKey}`：按时间排好的资产，已按 Policy 和成员的决定过滤 |
| 记行为 | `POST /api/v1/photos/libraries/{libraryId}/memories/{storyKey}/actions`：`{kind, assetId?}`，只写当前成员自己的记录 |
| 存成相册 | `POST /api/v1/photos/libraries/{libraryId}/memories/{storyKey}/album`：复用已有的相册创建，相册名默认用标题 |
| 撤销隐藏、少推、去掉某张 | `DELETE /api/v1/photos/memory-preferences/{id}` |
| 出口 | 今天的回忆和单个回忆都可以带 `surface`：列表 `app`、`companion`，单个另有 `video`；不带就是 `app` |
| 墨水屏的回忆 | `GET /internal/photos/screen-memory`（相册主套接字，不在 `/api/v1/photos` 下，浏览器到不了）：`{memory}`，含封面缩略图；只回答家庭服务的进程，见 ADR 0043 |
| 今天的提醒 | `GET /api/v1/photos/memories/reminder`：`{memory}`，没有时 `memory` 为 `null` |
| 一年的回忆 | `GET /api/v1/photos/memories/years/{year}` |
| 宝宝月龄 | `GET /api/v1/family/memories`（家庭中心）：每个宝宝最近 7 天里最新的一段，含日子、是不是今天、标题、理由、封面和读者看得到的照片；只回答家庭成员 |
| 宝宝月龄的选片 | `POST /internal/photos/memories/select`（相册主套接字，带读者的会话，浏览器到不了）：`{assetIds, from, to}`，回 `{memory: {picks, coverId}}`，没有时为 `null`；共享图库不选时回 `{memory: null, off: true}`，家庭中心不存；不带照片时只回答开没开；最多 5000 个 ID |
| 自己的设置 | `GET`、`PUT /api/v1/photos/memory-settings`：`{reminders}` |
| 上公共屏 | `PATCH /api/v1/photos/libraries/{id}`（`{"publicScreens": true}`）；图库列表带 `publicScreens`，谁能开关同上 |
| 试用未评审的回忆 | `PATCH /api/v1/photos/libraries/{id}`（`{"memoryTrial": true}`）；图库列表带 `memoryTrial`，谁能开关同上。开或关都不删东西：上一次运行记作过期（`memory_runs.stale`），下一次每天那一遍（10 分钟内）按新设置重挑当天的回忆，在那之前照旧显示已挑好的；关着时读接口不显示人物与宠物、主题故事 |
| 开关回忆 | `PATCH /api/v1/photos/libraries/{id}`（`{"memories": false}`）；图库列表带 `memories`，谁能开关沿用 `canSetPeople`（私有图库的主人、共享图库的管理员，和其他 AI 开关一样）。关闭删掉这个图库的回忆、运行记录和展示记录，保留成员的决定、收藏和存成的相册；重新打开后，下一次每天那一遍（10 分钟内，中午以后也算）补上当天的回忆 |

故事键里有日期和类型，按规格（D1）设计成重算后不变的字符串，在路径里 URL 编码。私有图库和共享图库可能各有一个同键的故事，所以单个回忆的路径带上图库。打开昨天推送的回忆时，读这个故事最近一次被选中的那天。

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
- **年度回顾**：回忆一行右上角“回顾 2026 年”，这一行换成那一年的回忆，可以往前翻年，“回到今天”换回来。今天没有回忆时这一行不显示，入口也不在。
- **桌面提醒**：右上角提醒的一条，“去看看”打开相册并播放这个回忆；关掉或看过以后，这台设备上当天不再显示它。
- **本地 AI 设置**：每个图库多一个“回忆上公共屏”开关和一个“试用未评审的回忆”开关；最下面一节“我自己的”是成员本人的回忆提醒开关。

第 5 步按上面做完（[`Memories.tsx`](../../web/src/photos/Memories.tsx)），实现时定下的几处：

- 卡片上标题说多久以前，下面一行写照片的日期（如“2023 年 10 月 8–10 日”）和张数，两行不重复。本地 AI 写好标题以后换成它的标题，写不出或不合格时用模板（[`memoryread.go`](../../internal/photos/memoryread.go) 的 `lines`）。
- 菜单里的“收藏”写作“喜欢这个回忆”：相册还没有收藏夹，这一项只记下来，第 8 步学习时用。
- 幻灯片全屏时外面的提示看不到，所以存成相册、喜欢、去掉某张的提示显示在幻灯片里；隐藏和少推会退出幻灯片，提示回到相册窗口。菜单打开时幻灯片暂停。
- 每个回忆每天只记一次“展示”（页面不刷新时）。

## 跨进程契约与对照

几个进程接力（相册服务、Worker、Web），按[跨进程契约](../development/testing.md#跨进程契约)：

- **Go 与离线实验对照**（E3）：
  - 用 `ai/eval/memories_synth.py` 按固定种子生成几个合成图库，跑 Python 的一年模拟，把每天的故事（类型、故事键、入选照片、封面）存成样例；
  - Go 的测试读同一份样例，逐天比对；
  - 合成图库不含任何真实照片和地点，样例可以进仓库。
- **Worker 协议**：
  - `photo_signals`、`describe_photos`、`write_title` 各有一份请求和应答的样例，两边的测试都读（标题的在 [`testdata/memories-title`](../../internal/photos/testdata/memories-title/protocol.json)）；
  - Fake Provider 按图片哈希返回确定性的信号、描述和标题，供 Go 测试和系统测试使用。
- **隐私闸门写成 Go 的测试**：`ai/eval/memories_controls.py` 的检查（隐藏人物、回收站、截图证件、敏感画面、跨图库、标题里的隐藏人名）覆盖每日计算、读回忆接口、生成标题三条路径。
  - 第 4 步已写好每日计算和读回忆接口两条路径（[`memorygate_test.go`](../../internal/photos/memorygate_test.go)）：时钟走完一年，每天早上跑每天那一遍，两个成员读自己看到的每一个回忆。成员的决定在当天那一遍之后、就在正被展示的照片上生效，只有读接口自己的过滤能挡住。检查不跨图库、不出截图和 PNG、不出敏感画面、不出被隐藏人物、不出回收站和成员去掉的照片，隐藏的回忆不再出现，查看模式下没有回忆；违反 0。
  - 测试本身也验过：分别关掉读接口的隐藏人物、回收站、去掉照片、隐藏回忆四个过滤，以及每天那一遍的截图和敏感画面过滤，每次都报出违反。
  - 生成标题那条路径在 [`memorytitles_test.go`](../../internal/photos/memorytitles_test.go)：Worker 写出隐藏的人名、号码、超长标题，相册服务都不存；标题写到的人后来被隐藏，读接口退回模板。去掉生成时的人名检查或读接口的人物检查，测试都会失败。
- **规格的“关闭回忆”场景**在 [`memoryread_test.go`](../../internal/photos/memoryread_test.go) 的 `TestTurningMemoriesOffDeletesTheStoriesAndKeepsDecisions`：关闭后没有故事和展示记录，关闭时正在算的那一遍不写回；收藏、存成的相册、少推和去掉的照片都在；下午重新打开，下一遍就补上当天的回忆，去掉的照片不回来；隐藏过的回忆关了再开仍然不出现。分别去掉“写入前再看开关”“下午也补算”“删展示记录”，或者把收藏一起删掉，测试都会失败。

## 隐私与合规

- **本地处理**：信号、描述和标题都在无网络、读不到数据卷的 Worker 里做（ADR 0016）；每天那一遍在相册服务里做。后台生成不调用云端模型（G3）。
- **按成员隔离**：展示和行为只按成员存、只给本人看。行为不上报，上线后的七个比例只在设备上算（E4）。
- **许可**：进产品前，按[模型许可规则](../decisions/2026-10-10-model-license-rule.md)逐项确认（用户 2026-11-12 定：实验阶段只记录、不作淘汰理由）：
  - 重要性小头：权重用 CUFED 镜像训练，标注是 CC BY-NC 2.0（记录在案，当前阶段不影响选择）；
  - 敏感画面的两个分类器、MediaPipe 人脸关键点模型：许可只记录过，待核对；
  - GeoNames：CC BY 4.0，在“设置 → 概览”最后的署名行署名（[`PlaceCredit`](../../web/src/settings/PlaceCredit.tsx)）。
- **未成年人**：涉及未成年人的敏感数据一律不用，测试样例也不用（公共约定）。

## 步骤

一个里程碑分几个 PR，每步一个提交；开发期只在开发机验证，部署另行确认。

| 步骤 | 内容 | 完成标准 |
| --- | --- | --- |
| 1 | 地点：坐标迁移、导入时写入、旧照片补算、GeoNames 城市表与清单 | 导入与补算的测试通过；`location_removed` 的照片不写坐标 |
| 2 | 信号：`photo_signals` 表；Go 侧的重要性、文档分、S7 向量查询；Worker 的 `photo_signals` 操作与三个模型的清单、Fake、协议样例 | 互通测试通过；真实模型测试在 Debian 13 容器中与 `ai/eval` 的数值逐张一致 |
| 3 | 每天一遍：凌晨 4 点后的调度、五类故事、`stories` 与 `memory_runs` 表 | Go 与 Python 在合成图库上逐天一致；没有 Worker 时基础相册不受影响 |
| 4 | 接口与权限：读写接口、三张成员表、Policy、返回前再过滤、管理员查看模式 | 泄漏测试覆盖其他成员、查看授权、回收站与隐藏人物；隐私闸门的 Go 测试通过 |
| 5 | 界面：AI 聚合页的回忆一行、幻灯片、菜单、开关 | 本地 systemd 环境里用 Fake 走通，浏览器中核对 |
| 6 | 标题：`describe_photos`、`write_title`、G4 校验与模板退回 | 模型不可用时故事照常显示模板标题；样例上的校验结果与 `memories_titles.py` 一致 |
| 7 | 关闭与清除：`libraries.memories` 开关 | 规格“关闭回忆”场景通过 |
| 8 | 学习：Beta 系数与内容偏好，按图库学、默认关（成员表和 400 天保留已在第 4 步） | 成员表只有本人读得到；系数只调顺序、不放宽质量线，有单元测试；上线一个月后按真实数据复核先验 |
| 9 | 出口：统一出口函数；推送（相册自己的“回忆提醒”）、公共屏开关、年度回顾（第一批）；墨水屏“回忆”岗位、桌宠（第二批）；“做成短片”等剪辑中心收照片 | 隐私闸门的 Go 测试覆盖六个出口和屏真正拿到的回忆，零违反；推送的时段与配额有测试；公共屏的规则逐条变异都被测试抓到 |
| 10 | 宝宝月龄：家庭中心算日子、选一次存下，相册服务的选片接口；宝宝频道和 AI 聚合页展示 | 宝宝频道里出现月龄回忆，AI 聚合页当天只给家人；选片接口只用调用方看得到的共享图库照片，有泄漏测试 |
| 11 | 人物与宠物、主题的主人评审：合入后在实验 NAS 上，评审的图库先打开“试用未评审的回忆”，按真实日子攒故事；宝宝月龄先不评（见下文） | 人物与宠物、主题各自过闸门 ②（严格口径下限 ≥ 0.80）后默认打开；宝宝月龄继续关着 |
| 12 | 打包与实测：模型、小头和地名数据随 release 交付；系统测试用 Fake；合入后在实验 NAS 上量闸门 ③（见下文） | 载入模型后余 1 GiB；每天不含模型 ≤ 5 分钟 |

第 1、2 步互不依赖，可以并行；第 3 步要它们两个。第 6、9、10 步都只依赖第 3、4 步，可以并行。

### 第 11 步：主人评审

用户 2026-12-21 定：人物与宠物、主题等本分支合入、装到实验 NAS 以后在产品里评，不离线补算人脸和主题标签来模拟一年；宝宝月龄先不评。

- **前提**：本分支合入上游并装到实验 NAS。导出要由有 root 权限的人在 NAS 上运行：管理员查看模式按设计读不到成员的回忆，开发者账号也读不到成员数据（[开发者账号](../decisions/2026-11-23-developer-ssh-accounts.md)）。
- **谁评**：每个图库的主人评自己图库推出的故事。私有图库的试用开关只有主人能开，所以参加的人自己在本地 AI 设置里打开；人物故事只算起了名字、至少 20 张照片的人和宠物，参加的人要先在人物页给常拍的人起名字。参加名单到时再定。
- **怎么收答案**：
  1. 用和 NAS 上已装版本相同的提交构建 [`tools/memoryreview`](../../tools/memoryreview/main.go)，在 NAS 上以 root 运行 `memoryreview -root /srv/a-nas/data/photos -since <开始评审那天> -out <新目录>`；共享图库也要评时，加 `-shared-reviewer <评它的管理员的用户 ID>`。它把相册的数据库只读地拷一份到临时目录再读，用完删掉，不改图库；按每个图库主人在应用里看到的样子（[`ReviewMemories`](../../internal/photos/memoryreview.go)）导出试用图库的人物与宠物、主题故事：日期、照片原图、封面、标题和下面那句说明。输出目录只有 root 能读，里面是参加者的原图。
  2. 在开发机上用离线评审页 [`memories_review.py`](../../ai/eval/memories_review.py) 的 `nas` 把导出转成故事和标题，再每个图库出一页（`page --photos <导出目录>/photos --form owner --user <图库>`），每个主人只拿到自己那页；交回的答案用 `score` 计分。
  3. 答案跟着页面上的照片和标题记，照片或标题变了要重评（PR #983 的评审意见）；严格口径和前三类相同。
- **要多少**：每类至少 11 个全对，或 20 个里最多错 1 个（单侧 95% Wilson 下限 ≥ 0.80）。
- **要等多久**：产品每天只算当天，故事按真实日子攒。人物故事每 21 天最多一个，主题每 30 天最多一个，同一主题同一年的故事一年只出一次，而且都排在那年今日、出游、事件之后。主题只用往年的照片，团队图库的照片多是 2025–2026 年拍的，2027 年起 2026 年的才算往年，主题可能很久凑不够 11 个。建议攒满一个月后看数，再定要不要加图库。
- **宝宝月龄**：选的都是孩子的照片，不收集，也不评。继续关着，家庭自己给共享图库打开试用开关才看得到；有家长愿意在自家产品里看一轮、只交回对错不交照片时再评，过了闸门 ② 才默认打开。

### 第 12 步：打包与实测

用户 2026-12-21 定：本地能做的都做，闸门 ③ 等合入、装到实验 NAS 后再量。

- **随 release 交付的**：
  - 重要性小头：权重和短语编进相册服务（[`signals.v1.json`](../../internal/photos/memories/signals.v1.json)），不另交付。
  - 三个信号模型：Worker 的模型角色 `nsfw-marqo`、`nsfw-falconsai` 和 `face-landmarker`（[`content.sh`](../../scripts/lib/content.sh)），每个是一个内容包，`a-nas` 包链接到 `/usr/lib/a-nas/ai/<角色>.<扩展名>`，Worker 单元带上对应的参数。
  - 地名表：清单 [`geonames-places-zh.json`](../../deploy/places/geonames-places-zh.json) 固定大小和 SHA-256。内容包 `a-nas-places-<哈希前 12 位>` 装到 `/opt/a-nas/places/<哈希>/`，`a-nas` 包链接成 `/usr/lib/a-nas/photos/places.tsv.gz`，相册服务启动时读，`ANAS_PHOTOS_PLACES` 可以改路径。缺了或读不出来时，相册照常运行，日志记一条警告，没有出游。开发机上读真表约占 41.5 MiB 内存，用 0.65 秒（2026-12-21）。导出脚本写的 gzip 头里没有时间和文件名，同一张表重新生成，字节不变；2026-12-21 用当前脚本重新生成，内容与 12-11 的一样。
  - 署名：“设置 → 概览”最后的署名行加上 GeoNames。
  - 更新服务清理旧内容包时也认 `a-nas-places-*`。
- **合入前要做的**：三个模型和地名表还没传到模型仓库，`make release` 要它们，`fetch-models.sh` 默认也取它们。合入前要用 `scripts/fetch-models.sh --publish` 发布这四个文件，并放进发布用的内容库：模型放在 `models/<SHA-256>/`，地名表放在 `places/<SHA-256>/`。发布要用户同意。
- **系统测试**：替身内容里，地名表是测试用的虚构地点，Worker 用 `--fake-signals` 运行。系统测试核对：
  - 三个模型和地名表的链接指向各自的内容包；
  - Worker 算出了照片的信号（Catalog 里有 `memories-pixels/v1` 的行）；
  - 相册服务读到了地名表；
  - 重启后，每天那一遍跑了成员的图库，日志记下了耗时；
  - 成员读得到当天的回忆。

  每天那一遍 04:00 以后才跑，容器用的是 UTC，所以 UTC 04:00 以前测试临时给相册服务设成东八区。替身数据凑不出故事，故事的内容由 Go 测试核对。
- **闸门 ③ 在实验 NAS 上怎么量**（合入、装到实验 NAS、团队图库打开回忆以后）：
  - 每天不含模型 ≤ 5 分钟：`journalctl -u anas-photos.service --since today -o cat | grep 'photo memories chosen'`，看 `seconds` 和 `cpu_seconds`。`cpu_seconds` 是整个相册服务进程的，同时在做的别的事也算进去，只会偏大。连看一周取最大值，同时记照片总数和图库数。
  - 载入模型后余 1 GiB：门控在加载模型前按清单的 `memoryBytes` 核对，不够就不加载（[资源策略](photo-objects.md#资源策略)）。实测看信号任务跑着时 Worker 的内存峰值（`systemctl show -p MemoryPeak anas-ai.service`）和设备可用内存的最低值，再核对清单里开发机上测的三个模型的内存在 NAS 上还对不对。
  - 结果写进[验收手册](../runbooks/accept-features-on-experimental-nas.md#相册)。

## 已定的决定

用户在起草和实现时定下的事（2026-12-11、2026-12-14、2026-12-21），日期、内容和理由都写在决定记录里，本文各节只写做法：

- [相册回忆接进相册服务时定下的决定](../decisions/2026-12-11-photo-memories-implementation-decisions.md)：范围、出口、每天几点算、标题校验、学习、未评审的类别和试用开关、评审在哪做、第 12 步做到哪。
- [宝宝月龄回忆](../decisions/2026-12-11-photo-memories-baby-months.md)：做多少、谁看得到、先不评。
- [推送与公共出口的默认值](../decisions/2026-12-11-photo-memories-push-defaults.md)。
- [回忆用到的模型与权重能否进产品](../decisions/2026-12-11-photo-memories-model-licenses.md)：重要性小头保留，许可当前阶段仍只记录；进产品前的逐项确认还没做。
- 离线实验里定下的产品决定：[另一篇](../decisions/2026-11-12-photo-memories-offline-decisions.md)。

## 风险

- **Go 和 Python 两套实现可能慢慢分叉**：样例对照只覆盖合成图库，真实图库上的差异要靠实验 NAS 上的抽查。
- **标题的模型耗时长**：一个故事约 6 分钟，空闲时间少的设备上多半只能用模板标题。
- **人物、主题和宝宝月龄还没有真实评审**：过闸门前默认关（代码已关）。人物与主题要等合入后在实验 NAS 上按真实日子攒故事，主题可能很久凑不够数；宝宝月龄暂不评，有家长评之前一直默认关。图库打开试用开关后才看得到；打开的人看到的是还没验过的结果，界面上写明“还在评审，可能挑得不准”。
- **公共出口**：墨水屏和桌宠在客厅，谁都看得到。靠图库主人的开关、不出人物故事、早上不出人脸三条规则把关，规则已在隐私闸门里验过。
- **新加两个分类器和关键点模型**：Worker 的模型越来越多，加载顺序和内存准入要随之核对（[资源策略](photo-objects.md#资源策略)）。

## 关联

- 规格：[相册回忆](../specs/photo-memories.md)、[相册](../specs/photo-library.md)、[相册界面](../specs/photo-gallery-ui.md)、[墨水屏第二批](../specs/eink-screens-second-batch.md#回忆)
- 实施方案：[相册本地 AI](photo-ai.md)、[人物与宠物](photo-people.md)、[物体检测](photo-objects.md)、[文字识别](photo-ocr.md)
- 研究：[离线实验报告](../research/photo-memories-offline-experiment.md)、[团队图库主人评审分析](../research/photo-memories-owner-review-2026-12.md)、[重要性小头](../research/photo-importance-head.md)
- ADR：[0044 回忆按什么存、在哪里选](../adr/0044-store-memories-per-library-and-member-and-choose-them-in-the-photo-service.md)、[0043 墨水屏向相册取公共屏的回忆](../adr/0043-let-the-eink-screens-read-public-memories-through-the-family-service.md)、[0011 相册服务身份](../adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md)、[0016 AI 随系统内置安装](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)、[0028 可重建的向量索引](../adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md)、[0034 发布与回滚（迁移带 Down，决定 1）](../adr/0034-release-as-signed-debian-packages-and-update-devices-with-sysupdate.md)
- 决定：[接进相册服务时定下的决定](../decisions/2026-12-11-photo-memories-implementation-decisions.md)、[宝宝月龄回忆](../decisions/2026-12-11-photo-memories-baby-months.md)、[推送与公共出口的默认值](../decisions/2026-12-11-photo-memories-push-defaults.md)、[模型与权重的许可](../decisions/2026-12-11-photo-memories-model-licenses.md)、[AI 用空闲算力](../decisions/2026-10-13-ai-uses-idle-capacity.md)、[AI 内存余量](../decisions/2026-10-28-ai-memory-headroom.md)、[模型许可规则](../decisions/2026-10-10-model-license-rule.md)
- 打包：[`content.sh`](../../scripts/lib/content.sh)、[`build-content-packages.sh`](../../scripts/build-content-packages.sh)、[地名表清单](../../deploy/places/geonames-places-zh.json)、[系统测试](../../scripts/system-test.sh)
- 主人评审的导出：[`memoryreview.go`](../../internal/photos/memoryreview.go)、[`tools/memoryreview`](../../tools/memoryreview/main.go)
- 离线实验代码：[`memories_pipeline.py`](../../ai/eval/memories_pipeline.py)、[`memories_controls.py`](../../ai/eval/memories_controls.py)、[`memories_titles.py`](../../ai/eval/memories_titles.py)、[`memories_synth.py`](../../ai/eval/memories_synth.py)

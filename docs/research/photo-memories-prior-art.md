# 相册回忆的开源借鉴：先修时间和位置，再借 Ente 的行程规则

> 状态：调研报告，2026-12-03 写成；建议供方案参考，哪些已在离线实验里落地见离线实验报告  
> 更新日期：2026-12-09（整理进仓库：只改格式、术语和隐私相关的句子，结论和数字未改）  
> 适用范围：相册“回忆 / 精选”的召回、过滤、选片、控制与调度；对照 Ente、Immich、PhotoPrism、LibrePhotos、Nextcloud Memories 与苹果、谷歌的公开资料  
> 关联：[回忆方案（draft）](../specs/photo-memories.md)、[离线实验报告](photo-memories-offline-experiment.md)、[精读与新玩法](photo-memories-feature-review.md)、[团队图库主人评审分析](photo-memories-owner-review-2026-12.md)

> **编号**：文中 R1–R7、S1–S7、K1–K5、V1–V2、L1–L3、G1–G5、E1–E4、I1–I3、D1–D4 是方案里 40 个选型点的编号（例如 R5 是出游识别，S3 是截图与文档过滤，K1 是照片分，G3 是标题生成），逐条含义见[离线实验报告](photo-memories-offline-experiment.md)里的对照表；P0–P2 是本报告给建议排的优先级，P0 最先做；#855 是本仓库补齐拍摄时间与位置来源的 issue。“团队图库”指同事自愿上传到实验 NAS 的手机照片，本文只报汇总数字。

开源相册里，只有 Ente 做了和我们设计接近的整套“回忆”：多种回忆类型、按类型冷却、常住地和行程检测、按人脸和 CLIP 打分选片。Immich、Nextcloud Memories、LibrePhotos 基本停在“那年今日”这类规则召回，PhotoPrism 连“那年今日”都还没做。苹果和谷歌不公开排序公式，但公开了两样最值得照抄的东西：一是按“人 / 日期 / 地点”分“少一点 / 永不”两档的屏蔽控制，二是“估计出来的位置单独存、能改能删、不随分享外传”。对照我们的六个短板，最该借的不是模型，而是三组工程规则。第一组来自 PhotoPrism 和 LibrePhotos：时间、位置都记来源，低可信来源不覆盖高可信来源，查不到就记“未知”。第二组是 Ente v3 的常住地和行程规则：它在 2026 年 11 月换掉的旧检测器和我们的 R5 几乎一样，换掉的理由正是漏掉周末、短途和一日游。第三组也来自 Ente：那年今日至少要两个年份，按日历出的回忆只用别的类型没用过的照片。我们的 importance 打分、MMR 选片和带规则检查的 LLM 标题已经比所有开源项目走得远，这几块没有作业可抄，要做的是在团队图库上验证。建议顺序：先给 #855 的时间来源链补上优先级、合理性检查和按功能分级使用，同时把位置估计限定到同一成员、按精度分用途（P0）；再改行程检测和故事类型的认领顺序，上线屏蔽控制（P1）；反馈学习（L1–L3）在公开资料里找不到先例，先只记日志、影子运行。

> **读法**：带链接的说法来自源码、官方文档、PR 或 issue 原文；标“（推断）”的是调研笔记或我根据代码和我们的数据推出来的，没有实测；标“（我们的数据）”的是写作当周（2026-12 第一周）团队图库的实测，或 #855 草稿里的留一法结果。源码版本：Immich v3.4.2；Ente 主干提交 `1f189b5`（2026-12-03）；PhotoPrism、LibrePhotos、Nextcloud Memories 读的是 2026-12-03 的默认分支，行为可能比各自的正式版新。

## 一页结论：八条建议，前两条修数据底座

| 优先级 | 建议 | 借鉴自 | 补哪个短板 | 成本（我的估计） | 怎么验证 |
|---|---|---|---|---|---|
| P0-1 | 在 #855 的拍摄时间来源链上补三条：来源分数字优先级，低的不覆盖高的，手改的锁定；零值和离谱年份当“没读到”；按功能分级使用来源，“未知”和上传时间永远不进回忆 | PhotoPrism `TakenSrc`、LibrePhotos 日期规则、Ente 钟面时间标志、Immich 日期字段表 | 1（连带 3、4） | 低 | 用已有 EXIF 时间的 941 张做留一法，按来源量同日准确率；回忆里来源为“上传时间”的照片数为 0 |
| P0-2 | 位置估计只给“时间可信、有相机型号”的照片做；限定同一成员，优先同一设备；25 km 级的估计只用于行程归属和地级市命名；估计值单独存，可关、可一键清除、不外传 | PhotoPrism 位置估计及 #5062、#3232；Google 估计位置规则 | 2（连带 3） | 低 | 在现有留一法上按时间窗口、按“最近邻是不是同一设备”分档统计 |
| P1-3 | 常住地要求“跨度 ≥90 天、反复回来”；照片定不出家就用 NAS 所在城市，再没有就出不带“旅行”字样的多日故事；加“常去地点不算行程”、首尾修剪和一日游，张数门槛降到过夜 10 张、一日 15 张 | Ente v3 行程检测（PR #14444） | 3 | 中 | 旧 R5 和新规则在所有图库上并排跑；那个 5 天图库必须得出“家未知”；主人判“是不是一次出行” |
| P1-4 | 那年今日至少 2 个年份；只有一个年份时交给事件故事承接；按日历出的回忆只用别的类型没用过的照片；加“上周”“上个月精选” | Ente 的那年今日、时间、填充三类，Google 月度精选，LibrePhotos 整月兜底 | 4 | 低–中 | 重跑模拟一年，看类型占比、事件被去重删掉的次数、空白天数 |
| P1-5 | 屏蔽做成“人 / 日期 / 地点 × 少一点 / 永不”，加“类似的少一点”和“重置”；按成员生效；在统一出口执行，并且放在 VLM 之前 | Apple《个人安全指南》、Google 回忆设置 | 5 | 低–中 | 注入屏蔽项，模拟一年里所有生成路径出现 0 次 |
| P2-6 | 选片：命名人物的脸比路人权重高；近重复“剩得够才去”；人物故事相邻照片至少隔 10 分钟；importance 头按事件类型训练 | Ente 选片器，CUFED 论文和 BMVC 2017 | 5 | 前三项低，最后一项中 | CUFED 上分事件类型算 NDCG；团队图库主人判关键照片 |
| P2-7 | 规则部分每天全量重算，只存显示日志和按“故事身份”缓存的 LLM 文案；夜里预生成明天的文案；故事身份按包含的照片认 | Ente 的缓存和显示日志、Immich 的落库事故、LibrePhotos 按照片认相册 | 稳定性、模型开销 | 中 | 同一天重跑两次没有重复；Immich 踩过的日期边界写成回归用例 |
| P2-8 | 评测加“某类故事空白天数”这类回放指标；稀有类型先合并卡 Wilson 门槛 | Ente PR #14575 | 6 | 低 | 不适用 |

这样排的理由很简单。P0 两条改的是所有召回的输入：R1 切事件、R2 那年今日、R5 出游和 G3 的卡片都靠时间和位置。底座不修，团队图库上的评测量到的多半是数据缺口，而不是推荐的好坏。这两条都便宜，#855 已经覆盖了大半。P1 三条对应用户最直接看到的毛病：一年里几乎看不到行程，那年今日刷屏，不想看的人和日子关不掉。P2 是打磨和稳定性。

反馈学习单独说。Ente 计算回忆的输入里根本没有收藏、点赞、跳过这类字段（[Ente input.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/input.rs)），Immich 的收藏只是让回忆不被 30 天清理（[Immich memory.table.ts](https://github.com/immich-app/immich/blob/v3.4.2/server/src/schema/tables/memory.table.ts)），苹果和谷歌没有公开。L1–L3 没有可借的先例，在 7–8 人的团队图库上一周也攒不了多少反馈。所以先把“显示 / 打开 / 看完 / 移除 / 收藏”记成日志，让 Thompson 采样影子运行、只记它会选什么，等反馈量够了再让它接管（推断）。

## 各家怎么做：只有 Ente 做了全套，其余多停在“那年今日”

下面两张表把各家并排放。带 ※ 的格子是推断，其余来自源码或文档，出处在表后和第 3 节。

**表 1　开源相册**

| 维度 | Immich v3.4.2 | Ente（2026-12 主干） | PhotoPrism | LibrePhotos | Nextcloud Memories |
|---|---|---|---|---|---|
| 回忆类型 | 2 种：那年今日、生日 | 8 类：那年今日、人物（4 个子类加生日）、行程、48 个 CLIP 主题、时间类（上周、上月、N 年前、历年）、填充、特别回忆（仅内部开关），另有只在调试里出现的常住地 | 没有那年今日（#720 从 2020 年开到现在）；只有 Moments 智能相册：国家加年、省、标签主题、月份、文件夹 | 事件相册（要手动点生成）和回忆页（那年今日） | 那年今日 |
| 召回与切分 | 照片当地日历日的月日精确匹配，过去每年一条 | 那年今日：未来 3 天内有周年、≥5 张、≥2 个年份 | SQL 计数，阈值 ⌊log2 N⌋+1；不切事件 | 事件：相邻不到 36 小时就并组，≥2 张；回忆：周年 ±3 天，全空就退到整月 | 每年今天 ±3 天；间隔超过 30 天切组 |
| 常住地与行程 | 无 | 常住地：0.6 km 聚类，±182 天窗口内反复出现、占 20% 拍摄日；行程：离家 ≥50 km，断档 3 天切开（国外 7 天），过夜 ≥10 张、一日游 ≥15 张 | 无（只有“国家加年”） | 无 | 无 |
| 缺时间 | 取上传端时间、文件创建和修改时间里最早的，写进同一字段，不记来源 | EXIF → 安卓文件名 → 修改时间 → 上传时间；记录有没有拍摄钟面时间，“某一天”类回忆只用有的 | 来源加优先级：元数据 16 > 文件名 4 > 修改时间 3 > 文件时间 1，低的不覆盖高的 | 有序规则表，默认不用文件修改时间；都不命中就为空，不进事件和回忆 | 几个 EXIF 字段 → 文件修改时间（按服务器时区） |
| 缺位置 | (0,0) 当没有；不估计 | (0,0) 当没有；不估计；出行期间别人共享的、50 km 内的照片可并入行程 | 前后 37 小时邻居插值或沿用；要求时间可信、有相机信息；不限用户 | 不估计 | 不估计 |
| 选片与封面 | 每天取 20 张，取哪 20 张由数据库扫描顺序决定※；封面是最早一张 | 人脸权重 × 1000 + “怀旧”CLIP 相似度；相邻隔 10 分钟、余弦 > 0.8 算近重复（不够长就放宽）；封面是第一张没看过的 | 只统计质量分 ≥3 的照片 | 排除截图、文档、隐藏、归档；封面按评分；每年最多 200 张 | 每组随机 10 张，随机选封面 |
| 标题 | “N 年前”或日期；生日带人名 | 本地化模板，不用语言模型；行程地名按城市、两城合称、国家的规则选 | “国家或省 + 年”“月 + 年”或主题名 | 星期 + 时段 + 人物 + 地点，例如“周三下午和某人在某地” | “N 年前” |
| 去重与冷却 | 没有冷却；每个日子只生成一次 | 冷却日志：人物最长 48 天、主题 30 天、行程 120 天（常青行程 360 天）；时间类和填充类只用没用过的照片 | 用户删掉的 moment 不再恢复 | 无 | 按当天缓存 |
| 反馈与控制 | 收藏（不被清理）、删整条、移单张；隐藏人物在查询时排除 | 人物可设“不在回忆中出现”；归档或隐藏相册；收藏和删除不影响以后的计算 | 设置里可关 Moments | 无专门控制 | 可调天数范围和每年张数 |
| 调度与开销 | 夜间任务预生成“今天 ±3 天”并落库；未收藏的 30 天后删除 | 每 3 天在手机上全量重算当前和下一周期；10 万张约 0.1–0.5 秒 | 后台 worker，和索引互斥 | 打开页面时现算 | 前端现算，按天缓存 |

**表 2　大厂和我们**

| 维度 | Apple Photos | Google Photos | A-NAS 设计（现状） |
|---|---|---|---|
| 回忆类型 | 围绕重要的人、常去地点、过去的旅行、事件；“Together”类；一句话生成的回忆 | 时间型（N 年前、月度精选）、主题型（Little patterns、节日、旅行）、创作型、互动型 | R1 事件、R2 那年今日、R3 人物、R4 主题、R5 行程 |
| 召回与切分 | 以 moment（按时间、地点连起来的一段）为基本单位，进私有的端侧知识图谱 | 未公开 | 6 小时断档切事件，一天从 04:00 算，≥6 张 |
| 常住地与行程 | 知识图谱里有“常去地点、过去的旅行”，判定方法未公开 | 有旅行回忆，方法未公开 | 常住城市 = ±6 个月内占定位天 ≥15%，至少 10 个定位天；离家 >10 km；≥20 张且 ≥2 天 |
| 缺时间 | 未公开 | 可手改日期，方法未公开 | 只读 `DateTimeOriginal`，读不到就按上传时间排（#855 提议来源链） |
| 缺位置 | 未公开 | 用地标和与本库定位照片的相似度估计；估计值可改可删、可关、分享时不带出去 | 产品里没有；原型用 2 小时邻居，99% 在 25 km 内 |
| 选片与封面 | 工具类内容过滤 + 场景标签 + 美学分；封面参考差分隐私学到的“标志性场景”热度；用图像向量去重 | 未公开 | K1 打分（importance 头占 .40）+ MMR + 时间桶，6–20 张 |
| 标题 | 场景分析参与给视频回忆起标题 | 旅行和事件回忆可改名 | 本地 VLM 描述 3 张关键照片 → LLM 按卡片写标题 → 规则检查，不过就用模板 |
| 去重与冷却 | 未公开 | 未公开 | S2 连拍去重；R6 跨类型和 365 天跨日去重；按类型冷却 7 / 60 / 21 / 30 天 |
| 反馈与控制 | 对人、日期、地点“少展示 / 永不展示”，“少展示类似的回忆”，重置 | 隐藏面孔（少展示 / 屏蔽）、隐藏日期、移除单张或整条、改名；每类回忆单独开关、单独关通知 | L1–L3 已设计、未测试；产品里有隐藏人物 |
| 调度与开销 | 全量人物聚类在夜间充电时跑，新照片增量归类 | 部分回忆在设备本地生成 | 规则部分每天约 0.3 秒；模型部分每条约 1.3 分钟 |

主要出处：Immich 的 [memory.service.ts](https://github.com/immich-app/immich/blob/v3.4.2/server/src/services/memory.service.ts)、[asset.repository.ts](https://github.com/immich-app/immich/blob/v3.4.2/server/src/repositories/asset.repository.ts#L460-L508)、[metadata.service.ts](https://github.com/immich-app/immich/blob/v3.4.2/server/src/services/metadata.service.ts#L1014-L1081)；Ente 的 [mod.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/mod.rs)、[selector.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/selector.rs)、[homes.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/trips/v3/homes.rs)；PhotoPrism 的 [src.go](https://github.com/photoprism/photoprism/blob/develop/internal/entity/src.go)、[photo_estimate.go](https://github.com/photoprism/photoprism/blob/develop/internal/entity/photo_estimate.go)、[moments.go](https://github.com/photoprism/photoprism/blob/develop/internal/photoprism/moments.go)；LibrePhotos 的 [memories.py](https://github.com/LibrePhotos/librephotos/blob/dev/apps/backend/api/views/memories.py)、[auto_albums.py](https://github.com/LibrePhotos/librephotos/blob/dev/apps/backend/api/albums/auto_albums.py)、[date-rules.md](https://github.com/LibrePhotos/librephotos/blob/dev/apps/docs/docs/user-guide/settings/date-rules.md)；Nextcloud Memories 的 [OnThisDay.vue](https://github.com/pulsejet/memories/blob/master/src/components/top-matter/OnThisDay.vue)、[Exif.php](https://github.com/pulsejet/memories/blob/master/lib/Exif.php)；苹果的 [人物识别](https://machinelearning.apple.com/research/recognizing-people-photos) 和 [场景分析](https://machinelearning.apple.com/research/on-device-scene-analysis) 两篇；Google 的 [回忆帮助页](https://support.google.com/photos/answer/9454489?hl=en) 和 [位置帮助页](https://support.google.com/photos/answer/6153599?hl=en)。

从两张表能看出四件事。**第一，回忆类型做得越多，越晚才做。** Immich 在 v1.129.0 的发布说明里写过“按地点、人物、日期范围、事件的更多回忆类型”（[v1.129.0](https://github.com/immich-app/immich/releases/tag/v1.129.0)），但维护者在 2025-11 明确说“目前没有计划”，以后倾向于交给插件（[discussion #2836](https://github.com/immich-app/immich/discussions/2836)）。Ente 则在 2026 年 10 月底到 12 月初把整套回忆从 Dart 重写成 Rust，11-05 换了行程检测器，11-16 加了三种特别回忆（只对内部用户开）。所以 Ente 的阈值是新的，也还在变；行程和常住地是大家都还在改的难点。

**第二，缺时间的处理分成两派。** 一派是“总得有个时间”：Immich 取文件时间里最早的（[metadata.service.ts](https://github.com/immich-app/immich/blob/v3.4.2/server/src/services/metadata.service.ts#L1014-L1081)），Nextcloud Memories 用文件修改时间（[Exif.php](https://github.com/pulsejet/memories/blob/master/lib/Exif.php)），Ente 最后退到上传时间。另一派是“宁缺毋错”：LibrePhotos 默认不用文件修改时间，查不到就为空，不进事件和回忆（[date-rules.md](https://github.com/LibrePhotos/librephotos/blob/dev/apps/docs/docs/user-guide/settings/date-rules.md)）。PhotoPrism 在中间：用修改时间，但给它最低的优先级，并标成“不可信”（[photo_datetime.go](https://github.com/photoprism/photoprism/blob/develop/internal/entity/photo_datetime.go)）。#855 选的是第二派，方向是对的。

**第三，反馈都很弱，控制才是大厂下功夫的地方。** 没有一家开源项目让收藏或跳过改变以后的推荐。苹果和谷歌公开的也都是用户主动关掉什么，而不是系统猜用户喜欢什么。

**第四，规则部分大家都很便宜，没人每条回忆跑一次大模型。** Ente 修掉常住地合并时的立方级复杂度后，10 万张从 34.7 秒降到 0.12 秒（[PR #14411](https://github.com/ente-io/ente/pull/14411)），加上特别回忆是 479 毫秒（[PR #14616](https://github.com/ente-io/ente/pull/14616)），和我们的 0.3 秒同一个量级。开源里没人用语言模型写标题。最接近我们 G2 的是 LibrePhotos 的照片描述：它只用一个 450M 参数的视觉语言模型，约 370 MB，运行时约 0.9 GB 内存，老 CPU 上几秒一张，并把已识别的人名和地名写进提示词（[image-captioning.md](https://github.com/LibrePhotos/librephotos/blob/dev/apps/docs/docs/user-guide/image-captioning.md)）。另外，LibrePhotos 的标题用照片时间拼出“星期 + 时段”（[album_auto.py](https://github.com/LibrePhotos/librephotos/blob/dev/apps/backend/api/models/album_auto.py)）。这说明时段词可以直接从可信的拍摄时间里来，不一定要等描述里出现。G4 现在只在描述里有时段词时才放行，可以考虑放宽到“时间来源可信时也放行”（推断）。

## 逐条对照：六个短板各借什么、怎么改、怎么验

### 短板 1：缺拍摄时间——#855 方向对，还差优先级、合理性检查和分级使用

**借鉴什么。** PhotoPrism 给拍摄时间记来源 `TakenSrc`，每个来源有固定优先级：文件系统时间 1、估计 2、修改时间 3、文件名 4、EXIF 等元数据 16、XMP 32、手动 64。低优先级的来源永远不覆盖高优先级的值，所以手改的时间重新索引也冲不掉（[src.go](https://github.com/photoprism/photoprism/blob/develop/internal/entity/src.go)、[photo_datetime.go](https://github.com/photoprism/photoprism/blob/develop/internal/entity/photo_datetime.go)）。它还有一个 `TrustedTime()`：时间来自估计或修改时间、是零值、或时区未知的，都算“不可信”（[photo_datetime.go](https://github.com/photoprism/photoprism/blob/develop/internal/entity/photo_datetime.go)）。LibrePhotos 更严：默认规则里没有文件修改时间，所有规则都不命中就留空，这类照片不进事件也不进回忆；手动设的时间界面上标“Set by you”，任何重扫都不覆盖（[date-rules.md](https://github.com/LibrePhotos/librephotos/blob/dev/apps/docs/docs/user-guide/settings/date-rules.md)、[auto_albums.py](https://github.com/LibrePhotos/librephotos/blob/dev/apps/backend/api/albums/auto_albums.py)）。它的文档估计，真实图库里**约 10%–20% 的照片日期元数据不完整**（[date-rules.md](https://github.com/LibrePhotos/librephotos/blob/dev/apps/docs/docs/user-guide/settings/date-rules.md)）。我们团队图库是 6.7%（我们的数据），在这个范围以下。

Ente 给每张照片记一个“有没有拍摄钟面时间”的标志，“某一天”这类特别回忆只用有钟面时间的照片（[photo.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/photo.rs)、[PR #14616](https://github.com/ente-io/ente/pull/14616)），也就是按功能决定用不用某个来源。Immich 给了一份现成的日期字段顺序：`SubSecDateTimeOriginal`、`SubSecCreateDate`、`DateTimeOriginal`、`CreationDate`、`CreateDate`、`MediaCreateDate`、`DateTimeCreated`、`GPSDateTime` 等 11 个，取第一个能解析的（[metadata.service.ts#L44-L80](https://github.com/immich-app/immich/blob/v3.4.2/server/src/services/metadata.service.ts#L44-L80)）。它还有 `lockedProperties`，手改过的时间和位置会锁住，不被重新提取覆盖（[database.ts#L603-L611](https://github.com/immich-app/immich/blob/v3.4.2/server/src/database.ts#L603-L611)）。Nextcloud Memories 拒绝 1800 年以前的日期和 QuickTime 的 1904-01-01 零值（[Exif.php](https://github.com/pulsejet/memories/blob/master/lib/Exif.php)），Ente 解析文件名时年份下限是 1990（[filename.dart](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/mobile/apps/photos/lib/module/metadata/filename.dart)）。

**怎么改。** #855 的来源链顺序不用动，补四件事。

第一，给每个来源一个数字优先级。写入时只允许同级或更高的来源覆盖，手改的最高，并且锁定。这样以后补跑估计、重新导入，都不会把好时间换成差时间。

第二，加合理性检查。Go 的零值 0001-01-01（NAS 读不出时间时就返回它）、1904-01-01、文件名里早于 1990 年的、晚于导入时间的，一律当作“没读到”。

第三，按功能分级使用来源。在留一法上给每个来源测一个“同一天准确率”，只有过线的来源能进事件切分和那年今日（R1、R2）。人物和主题回忆（R3、R4）对日期不敏感，可以接受估计来源，但 G3 的卡片上不写估计出来的日期。“未知”不进任何按时间的召回（推断，阈值待定）。

第四，存墙钟时间，偏移量另存一列；来自文件名和手改的时间没有偏移，就留空。LibrePhotos 和 Nextcloud Memories 都这样存（[date-rules.md](https://github.com/LibrePhotos/librephotos/blob/dev/apps/docs/docs/user-guide/settings/date-rules.md)、[TimelineWrite.php](https://github.com/pulsejet/memories/blob/master/lib/Db/TimelineWrite.php)）。Immich 早年按服务器日期分天，把晚上 7 点以后的照片放进了第二天的回忆（[issue #5877](https://github.com/immich-app/immich/issues/5877)）。

还有一件顺带的事。LibrePhotos 把截图和文档排除出回忆，代码注释的大意是：四年前的一张截图不是任何事情的回忆（[memories.py](https://github.com/LibrePhotos/librephotos/blob/dev/apps/backend/api/views/memories.py)）。#855 记录到这 68 张里有不少是截图、PNG 和聊天软件存下来的图（我们的数据）。可以先量一下补不回来的 39 张里有多少会被 S3 判成截图或文档。如果大部分是，就把 S3 在按时间召回里从“降权”改成“排除”，这个短板剩下的就不多了（推断）。

**成本。** 低。产品侧是 `ReadEXIF` 多读几个字段、加一列来源和一个比较函数，#855 已覆盖大半；运行时开销可以忽略。

**怎么验证。** 用已有 EXIF 时间的 941 张做留一法：藏掉 `DateTimeOriginal`，从第二个来源开始跑，按来源统计覆盖张数、同一天准确率和小时误差。iPhone 编号插值要重点补测，原型靠它补回了 11 张，但准确率还没量过。上线门槛写成两条硬指标：回忆里来源为“上传时间”的照片数为 0；那 68 张重新导入后，有来源的都能看到来源，没来源的显示“时间未知”。

### 短板 2：缺位置——2 小时邻居够用，但要限人、限设备、按精度分用途

**借鉴什么。** 开源里只有 PhotoPrism 做了位置估计。它只给“拍摄时间可信、而且有相机信息”的照片估坐标。做法是在前后 37 小时内找时间最近的两张有真实位置的照片（不用别的估计值）。两张都在 36 小时内、相距不到 100 km、插值精度好于 1 km 时，按移动轨迹插值；否则直接沿用最近那张的地点。时间不可信或没有相机信息的，只从标题、文件名、路径里猜国家。估计值 7 天内不重估，也不算“可信位置”（[photo_estimate.go](https://github.com/photoprism/photoprism/blob/develop/internal/entity/photo_estimate.go)、[photo_quality.go](https://github.com/photoprism/photoprism/blob/develop/internal/entity/photo_quality.go)）。

它踩过两个坑。一是邻居查询不分用户：两人的手机同步到同一个目录，人在不同时区时，伴侣的照片被标上了“我的”位置和时区（[#5062](https://github.com/photoprism/photoprism/issues/5062)）。二是关掉估计以后，已有的估计点删不掉，只能改数据库（[#3232](https://github.com/photoprism/photoprism/issues/3232)）。

Google 的规则可以直接当产品规格：估计依据是地标和与本库其他定位照片的相似度；只有估计的和手动加的位置能改能删，相机写的不能改；有总开关，关掉不会删已有估计；分享时不带出估计位置（[Google 帮助 6153599](https://support.google.com/photos/answer/6153599?hl=en)、[11190100](https://support.google.com/photos/answer/11190100?hl=en)）。Immich 和 Ente 都把 (0,0) 当作没有位置，也都不做估计（[Immich metadata.service.ts#L1083-L1087](https://github.com/immich-app/immich/blob/v3.4.2/server/src/services/metadata.service.ts#L1083-L1087)、[Ente photo.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/photo.rs)）。Ente 只在一个地方借用别人的照片：你出行期间、离你最近一张照片 50 km 内的共享照片可以并进这次行程；常住地和行程边界只看自己的照片（[trips/v3/mod.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/trips/v3/mod.rs)、[PR #14444](https://github.com/ente-io/ente/pull/14444)）。

**怎么改。** 我们的留一法已经说明：前后 2 小时内最近的定位照片 99% 落在 25 km 内（450 次）；只看画面相似、排除同一时刻的照片后，只剩 36%（我们的数据）。所以 #855 的“2 小时邻居、不用画面相似”是对的。在此之上补五条。

一是只给“时间来源可信”的照片估位置。时间本身是估出来的（编号插值、近似原图），就不再拿它去找时间邻居，免得两次估计的误差叠加。这是 PhotoPrism 的规则。

二是要有相机型号，并优先同一设备。没有相机型号的多半是转存图和截图，它们的拍摄地和你手机前后两小时的位置没有关系。iPhone 浏览器上传的照片还留着相机型号（#855），正好在可估范围里（推断）。

三是限定同一成员。#855 写的是“同一图库”，要确认团队图库里每个成员的图库是分开算的。PhotoPrism 的 #5062 就是因为没限定。

四是按精度分用途。25 km 级的估计只用于“这张照片在不在这次行程里”和地级市命名，不用于“大约在某个景点”这种细粒度的标题。如果以后想放宽窗口，比如同一天前后各有一张定位照片、两者相距不远，就先在留一法里量出新档的精度，再决定它能不能只用于“在不在家”这种粗判断（推断）。

五是照 Google 和 PhotoPrism 的教训办：估计值单独一列来源，界面写“大约在”，有总开关和“一键清除估计”，不写回文件，导出和分享时不带出去。

最便宜的一步其实在上传端。#855 记录到一位成员第一轮 180 张只剩 2 张带位置（我们的数据），在上传时提示“位置被去掉了”，比任何估计都管用。

**成本。** 低。估计本身是一次按时间的范围查询；开关、清除和来源列都是小改动。

**怎么验证。** 在现有留一法上加三组切分。第一组按窗口分档：30 分钟、2 小时、6 小时、同一天，分别看 25 km 命中率。第二组按“最近邻是不是同一设备”分开统计，量出团队图库里如果不限设备，会有多少张被别人的位置“传染”。第三组看下游：打开和关闭估计时，R5 找出的行程和标题里的地名变了多少。

### 短板 3：出游识别——R5 和 Ente 刚淘汰的旧行程检测器几乎一样

**借鉴什么。** Ente 的旧行程检测器（现在只在调试里用）要求离常住地 10 km 以外、至少 20 张、跨 2 天以上；常住地要至少 10 个拍摄日、跨度 ≥45 天（[trips/bases.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/trips/bases.rs)）。这和我们 R5 的“离家 >10 km、≥20 张且 ≥2 天、≥10 个定位日”几乎一样。Ente 在 2026-11-05 用 v3 换掉了它。PR 里写的理由是：旧版漏掉了很多真实的出行，比如周末、轻量出行、自驾和搬家前后的出行，还把其实在家的照片当成了出行（[PR #14444](https://github.com/ente-io/ente/pull/14444)）。

v3 的常住地规则是这样的。自己的照片先按 0.6 km 聚类，1.5 km 内的类再合并。某个点要在前后 182 天的窗口里有至少 6 个拍摄日、跨度至少 90 天，并且“反复回来”（365 天内至少 3 段连续拍摄，或者有一段连续拍摄 ≥90 天），才算常驻点。它的拍摄日占窗口内全部拍摄日 20% 以上，才算“住处”。每个住处的有效期向前后各延 60 天，所以搬家后旧住处会失效（[homes.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/trips/v3/homes.rs)）。

行程规则是：离当天的住处 ≥50 km、而且不在同一个城市圈，才算外出；超过 3 天没照片就切开，人在同一个外国时放宽到 7 天；过夜行程至少 10 张，一日游至少 15 张；同一目的地 25 km 内、182 天里去了 4 次以上的，算“常去地点”，不算行程；超过 30 天的按国家切段；首尾零星的照片去掉（[trips/v3/mod.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/trips/v3/mod.rs)）。

命名规则也是现成的：最大的城市超过一半，用城市名；两个城市合起来超过一半，用“A & B”；某个外国占 80% 以上、而且城市分散（相距 ≥100 km），用国家名（[naming.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/trips/v3/naming.rs)）。Ente 用一个约 6.8 万张的真实库回放两年，改完排期后，**“没有行程可看的天数”从 120 天降到 0**（[PR #14575](https://github.com/ente-io/ente/pull/14575)）。

**哪些不要照搬。** 有两条。第一，没有任何点够格当住处时，Ente 把拍摄天数最多的那一类当作永远有效的住处（[homes.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/trips/v3/homes.rs)）。我们那个“182 张定位照片只覆盖 5 天”的图库套这条规则，同样会把出行城市当成家，和现在的毛病一样（推断）。第二，Ente 只展示一年以前的行程（`MINIMUM_TRIP_AGE_DAYS = 365`，[surface.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/trips/surface.rs)）。照搬的话，照片大多是今年的新图库，一年内一条行程也看不到。Google 把旅行回忆按时间顺序穿插在照片网格里（[Google Blog 2021-12](https://blog.google/products/photos/poem-and-list-so-no-google-photos-memories-are-missed/)），说明近期的出行也可以出。

**怎么改。** 常住地改成“要反复出现”：在现有的 ≥15% 定位天之外，加上跨度 ≥90 天和“反复回来”两条。这样，5 天的集中拍摄不可能成为家。

照片定不出家时，用 #855 第 4 条已经提出的办法：以 NAS 所在城市作默认，成员可以在设置里改。连这个也没有时，只按国家判断，在国外的照片算外出（推断）。其余情况不出“旅行”，改出“在某市的 N 天”这类多日地点故事。G3 的卡片上不放“旅行”这个关系词，G4 自然不会让标题写出来（推断）。

行程规则分两步换。先加“常去地点不算行程”和首尾修剪，减少误报；再把门槛放到“过夜 ≥10 张、一日游 ≥15 张”，提高召回。离家距离用 10 km 还是 50 km，不要直接照搬。Ente 量的是到住处那个点（0.6 km 级）的距离，我们量的是到常住城市的距离，两者不能直接比。两个值都跑一遍，让主人判（推断）。

地名在地级市命名的基础上，加“A 和 B”两城合称；照片很分散时，退到省或国家。Ente 合并常住地聚类时遇到过立方级复杂度，网格化以后 10 万张从 34.7 秒降到 0.12 秒（[PR #14411](https://github.com/ente-io/ente/pull/14411)），我们写聚类时直接用经纬度网格索引。如果要移植 Ente 的 Rust 代码，而不只是借规则，先把许可证记下来。

**成本。** 中。规则本身几百行，难点是参数要在我们的图库上重新定。运行时仍在每日规则 0.3 秒的量级（推断，依据是 Ente 10 万张 0.12 秒）。

**怎么验证。** 旧 R5 和新规则在所有图库上并排跑，包括团队图库的 7–8 个成员和开发机上 4.7 万–10.9 万张的库。统计找到的出游数、“其实在家”却被判成行程的、“其实在外”却被判成家的。那个 5 天图库是硬性用例：新规则必须输出“家未知”，不能把出行城市当家。主人逐条判“这是不是一次出行”，过 Wilson 门槛。再学 Ente 做一年回放，看“没有行程可看的天数”。

### 短板 4：那年今日挤掉事件——让日历类回忆只捡剩下的照片

**借鉴什么。** Ente 的那年今日要求至少 5 张、来自至少 2 个不同年份（`MINIMUM_YEARS = 2`，[on_this_day.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/on_this_day.rs)）。只有一个年份的“N 年前”，交给排在最后的“时间”和“填充”两类，而这两类只用前面人物、行程、主题等没用过的照片（[mod.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/mod.rs)、[filler.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/filler.rs)）。也就是说，按日历出的回忆只捡剩下的，不跟有内容的回忆抢照片。

Ente 还有两类不依赖历史的回忆：上一个自然周、上一个自然月，各有至少 5 张就出，选 10 张（[time.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/time.rs)）。Google 有“月度精选”（[Google Blog 2021-05](https://blog.google/products/photos/new-memories-features-look-back/)）。LibrePhotos 的回忆在周年前后 3 天都没照片时，退到整月，理由是“精确的那年今日大多数天是空的”（[memories.md](https://github.com/LibrePhotos/librephotos/blob/dev/apps/docs/docs/user-guide/memories.md)）。

Immich 正好是反面：过去每一年只要那天有照片就出一条，不设最少张数（[asset.repository.ts#L460-L508](https://github.com/immich-app/immich/blob/v3.4.2/server/src/repositories/asset.repository.ts#L460-L508)）。新图库一年后几乎天天都有“1 年前”（推断），和我们 48 比 5 的结果是同一个原因。各家对每类回忆都设了最少素材：Google 的 Little patterns 至少 3 张（[Google Blog 2021-05](https://blog.google/products/photos/new-memories-features-look-back/)），Samsung 用一句话生成故事至少要 5 张符合条件的照片（[Samsung 支持](https://www.samsung.com/ae/support/mobile-devices/why-wont-my-story-generate-with-the-sentences-i-entered-in-one-ui-7s-gallery)）。

**怎么改。** 第一，那年今日改成至少 2 个年份。只有 1 个年份时，看当天照片是否大半属于同一个 R1 事件。是的话，就出这个事件的故事，用 K4 的时机分体现“一年前的今天”，并把它记作“事件已展示”。不是的话，单年份的那年今日只在当天没有别的可出时兜底（推断）。

第二，改 R6 365 天跨日去重的方向。事件和行程的照片在周年那天出现过，不该反过来把事件删掉；该让路的是通用的那年今日。

第三，加“上周”和“上个月精选”。用现有的 K1 打分和 V1 的 MMR 加时间桶就能选。Ente 的 `OverTime` 也是把时间等分成桶、每桶取最好的一张（[selector.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/selector.rs)）。一个刚建两周的图库就能出这两类。

第四，12 月可以出“今年精选”，但只在相册里放一张预览卡，不推送；用户说“不想看”就记住。这是 Facebook Year in Review 的教训，见第 4 节。

**成本。** 低到中。都是召回和去重规则的改动，不涉及模型；新类型要补几条标题模板。

**怎么验证。** 在团队图库上重跑模拟一年，比较改前改后：各类型故事数和占比、事件被去重删掉的次数、“当天没有任何故事”的天数、同一张照片 30 天内重复出现的次数。新类型和改过的那年今日照常让主人判“推得对吗”。

### 短板 5：人物、主题、反馈和控制——控制先上，学习先影子跑

**人物。** Ente 的人物回忆可以当 R3 的测试清单。它有四个子类：一人特写（照片里人脸 ≤1 张，超过 5 张）、“你和 TA”（有“我”、恰好 2 张脸，超过 5 张）、“上次见到 TA”（此人照片全部早于一年前）和生日。每期只轮到 1 个人，同一个人 48 天内不再出。选片后不足 5 张就作废，因为“相邻照片隔 10 分钟”会把连拍塌成 1 张（[people.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/people.rs)、[PR #14381](https://github.com/ente-io/ente/pull/14381)）。未命名人物只在已命名的重要人物少于 5 个时才兜底。我们 R3 只用命名人物，和 Ente 的默认一致。“你和 TA”要先认出“我”，所以测 R3 前要先在团队图库里给上传者自己的脸命名（推断）。Immich 的生日回忆要求人物有名字和生日，提前 3 天开始显示（[PR #30831](https://github.com/immich-app/immich/pull/30831)）。

**主题。** Ente 每期把 48 个 CLIP 主题打乱，取第一个“30 天内没出过、匹配 ≥10 张”的，每期只出 1 个（[clip.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/clip.rs)）。我们 R4 的 30 天冷却和它一样，可以再借“≥10 张”和“每期 1 个”。它的相似度阈值 0.225 是 CLIP 特有的，换到 EmbeddingGemma 上没有意义。它的主题表里有 BabySmiles 这类以婴幼儿为对象的主题；按我们“不使用涉及未成年人的敏感数据”的约束，这类主题不进我们的主题表和评测集。

**选片打分。** 开源里没有人用学习式的重要性打分。Ente 的分数是“人脸权重 × 1000 + 与‘怀旧’文本向量的相似度”，命名人物的一张脸记 10，路人记 1（[selector.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/selector.rs)、[store.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/store.rs)）。苹果的精选组合了工具类内容过滤、场景标签和美学分（[Apple 场景分析](https://machinelearning.apple.com/research/on-device-scene-analysis)）。我们的 importance 头在 CUFED 上 NDCG 0.694，高于美学提示分的 0.557（我们的数据），不用退回别人的做法。

可以借的有三点。一是 CUFED 论文本身的结论：不同人挑出的“重要照片”相当一致，而且取决于事件类型（[CVPR 2016](https://openaccess.thecvf.com/content_cvpr_2016/html/Wang_Event-Specific_Image_Importance_CVPR_2016_paper.html)）；后续工作把事件识别和重要性一起学，两者互相提升（[BMVC 2017](https://bmva-archive.org.uk/bmvc/2017/papers/paper094/index.html)）。CUFED 自带 23 种事件类型的标签，可以直接训练“按事件类型分”的头，或者把 R4 的标签作为输入（推断）。二是 Ente 的命名人物加权：如果 K1 的人物分（.30）还没区分认识的人和景点里的路人，就照它加权（推断）。三是 Ente 的近重复放宽规则：只有剩下的候选比目标张数多时才去近重复，宁可留相似照片，也不让回忆变短（[selector.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/selector.rs)）。小图库的故事常常凑不满 6 张，这条值得加进 V1（推断）。

**反馈。** 公开资料里没有人从反馈学习。Ente 的计算只看“各类回忆什么时候显示过”的日志。它用“看没看”做两件事：封面取第一张没看过的照片；连续 3 次打开 App 都没点回忆时，提前重算，并把正在显示的人物和主题回忆记为“已显示”（[memories_cache_service.dart](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/mobile/apps/photos/lib/services/memories_cache_service.dart)）。Immich 的表里有 `seenAt` 字段，注释是“用户上次查看的时间”（[memory.table.ts](https://github.com/immich-app/immich/blob/v3.4.2/server/src/schema/tables/memory.table.ts)），但网页端代码里没找到写它的地方（推断）。所以 L1–L3 没有先例可抄。建议先上 Ente 那种被动信号：显示过、打开过、看完、移除、收藏都记日志，“显示了没打开”算消耗、计入冷却；Thompson 采样先影子运行（推断）。

**控制。** 苹果的控制分三个维度、两档强度。对人可以“少展示”或“永不展示”；对一条回忆可以“少展示这一天 / 这个地点 / 这个人”；Mac 上还有“少展示类似的回忆”，以及全局的“重置推荐的回忆”。这组控制写在苹果的《个人安全指南》里（[Apple Support](https://support.apple.com/en-au/guide/personal-safety/ipsa4c9edc62/web)）。Google 有隐藏面孔（少展示 / 屏蔽）、隐藏日期、从回忆移除单张、移除整条、改名，每类回忆可以单独开关、单独关通知。帮助页还写明：设置了隐藏面孔以后，部分在设备本地生成的回忆就不再提供（[Google 帮助 9454489](https://support.google.com/photos/answer/9454489?hl=en)）。Immich 的隐藏人物只在查询时排除，PR 说明这不影响生成（[PR #20877](https://github.com/immich-app/immich/pull/20877)）。Ente 在生成前就把设了“不在回忆中出现”的人剔掉，改了人物就重算（[rust_memories_computer.dart](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/mobile/apps/photos/lib/services/memories/rust_memories_computer.dart)）。

我们的做法：照苹果的三个维度、两档强度做。“永不”是硬过滤；“少一点”是乘一个降权系数，并拉长冷却。控制按成员各自生效。检查放在一个统一的出口，而且放在 G2 之前，被屏蔽的人、日期或地点的照片根本不送进 VLM 和 LLM。做不到屏蔽检查的生成路径（比如以后的“一句话生成回忆”）先不开（推断，依据是 Google 的做法）。

**成本。** 控制是低到中，主要是界面，再加一个过滤函数；命名人物加权和“剩得够才去重”是低；按事件类型训练 importance 头是中。

**怎么验证。** 控制用自动测试：给一个成员注入被屏蔽的人、日期、地点，跑模拟一年的所有生成路径（每日、手动重算、带模型生成），出现次数必须为 0，被屏蔽的照片也不能出现在 VLM 的输入日志里。打分在 CUFED 上按事件类型分别算 NDCG，再在团队图库上让主人判封面和关键照片。

### 短板 6：评测——加回放指标，稀有类型先合并卡门槛

Ente 的评测思路和我们的“模拟一年”一样，可以直接借它的指标：用真实库回放，看“没有某类故事可看的天数”（[PR #14575](https://github.com/ente-io/ente/pull/14575)）。我们还可以加两个：同一张照片 N 天内重复出现的次数，以及当天没有任何故事的天数。

Immich 公开踩过的日期边界都应该写成回归用例：任务重跑出现重复回忆（[#16484](https://github.com/immich-app/immich/issues/16484)，[#22559](https://github.com/immich-app/immich/issues/22559) 至今未关）；1 月 1–3 日漏掉去年的照片（[PR #23832](https://github.com/immich-app/immich/pull/23832)）；傍晚的照片进了第二天（[#5877](https://github.com/immich-app/immich/issues/5877)）；补传的旧照片进不了已经生成过的日子（[#19596](https://github.com/immich-app/immich/issues/19596)）。2 月 29 日在平年会怎样，Immich 的代码看起来会报错，但没人测过（推断），我们也加一条。

Wilson 门槛的样本量要提前算清楚。按闸门的口径（单侧 95% Wilson 下限，z = 1.645），要让下限 ≥0.80，需要 **11 条全对，或 20 条错 1 条，或 28 条错 2 条，或 35 条错 3 条**（2026-12-11 按 Wilson 公式重算；原先按双侧 95% 算的是 16、25、33、40 条）。标题真实性的 87/90 下限约 0.92，已经过线；但团队图库只找到 3 次行程，3 条全对的下限只有 0.53。所以每种类型单独卡门槛的话，行程、人物这些稀有类型短期内过不了。建议门槛按全部故事合并卡，各类型只报区间，攒够样本再单独判（推断）。时间和位置的补全统一用留一法评测，和推荐本身的主人评判分开记，免得把数据缺口算成推荐的错。

### 顺带：调度和开销——规则全量重算，只缓存模型输出

**借鉴什么。** Ente 每 3 天全量重算一次，一次算出当前和下一周期；只把要显示的回忆、各类已显示日志和常住地存成本地缓存；算失败就保留旧缓存；ML 索引没就绪时先出简单回忆，智能回忆之后再补（[memories_cache_service.dart](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/mobile/apps/photos/lib/services/memories_cache_service.dart)）。Immich 夜间预生成“今天 ±3 天”并落库，问题见下一节。苹果把全量人物聚类放在夜间充电时跑，新照片只做增量归类（[Apple 人物识别](https://machinelearning.apple.com/research/recognizing-people-photos)）。LibrePhotos 的事件相册按“包含的照片”认，新照片把两个事件连起来时，把较新的相册并进最老的那个（[auto_albums.py](https://github.com/LibrePhotos/librephotos/blob/dev/apps/backend/api/albums/auto_albums.py)）。

**怎么改。** 规则部分只要 0.3 秒，就每天全量重算，不把故事列表当成数据源落库。落库的只有两样：显示日志，以及按“故事身份”缓存的 LLM 文案。故事身份用“类型 + 照片集合的哈希 + 模型和提示词版本”，加唯一约束。照片集合变化不大时（比如 #855 补回时间后，有几张照片挪进来），按重叠度认成同一个故事，沿用身份和冷却（推断）。

模型部分照 Ente 的“当前 + 下一周期”，夜里空闲时预生成明天的文案。按每人每天最多 3 条、8 个成员、每条 1.3 分钟粗算，一晚最多约 31 分钟（推断）。文案没生成完就先用模板标题，我们已经有这个兜底。降开销还有一个可以试的方向：LibrePhotos 用 450M 参数的视觉语言模型做描述，约 0.9 GB 内存，老 CPU 上几秒一张（[image-captioning.md](https://github.com/LibrePhotos/librephotos/blob/dev/apps/docs/docs/user-guide/image-captioning.md)）。可以拿一个小模型替换 G2，用现有的真实性评测（87/90）对比；没有对比数据之前不要换（推断）。

**成本。** 中。

**怎么验证。** 同一天跑两次，不出重复故事；改一张照片的时间，故事身份不变、冷却不重置；在 i3 上量一晚的实际耗时。

## 不要照搬的做法：别人公开踩过的十个坑

| 做法 | 谁踩的 | 结果 | 我们怎么避免 |
|---|---|---|---|
| 回忆落库，用一个全局的“已生成到哪天”状态防重复 | Immich | 重复回忆（[#16484](https://github.com/immich-app/immich/issues/16484)；[#22559](https://github.com/immich-app/immich/issues/22559) 至今未关）；某些用户没有回忆，要清表重跑（[#25759](https://github.com/immich-app/immich/issues/25759)）；补传旧照进不了已生成的日子（[#19596](https://github.com/immich-app/immich/issues/19596)）。表上没有唯一约束，是笔记从表定义推出来的 | 规则全量重算；只落库显示日志和文案缓存，用故事身份做唯一键 |
| 没有 EXIF 时取最早的文件时间，写进同一字段，不记来源 | Immich（[metadata.service.ts](https://github.com/immich-app/immich/blob/v3.4.2/server/src/services/metadata.service.ts#L1014-L1081)） | 回忆分不清真时间和兜底时间；解析文件名日期的两个 PR 都关了，没合并（[#26474](https://github.com/immich-app/immich/pull/26474)、[#28237](https://github.com/immich-app/immich/pull/28237)） | 来源必记；文件时间和上传时间不进回忆 |
| 没有 EXIF 时用文件修改时间（按服务器时区），每组随机 10 张、随机封面、不过滤 | Nextcloud Memories（[Exif.php](https://github.com/pulsejet/memories/blob/master/lib/Exif.php)、[OnThisDay.vue](https://github.com/pulsejet/memories/blob/master/src/components/top-matter/OnThisDay.vue)） | 复制或同步那天会被当成“回忆”（推断） | 同上，加 S3 过滤 |
| 位置估计不分用户，关掉后清不掉 | PhotoPrism | 伴侣的照片被标上我的位置和时区（[#5062](https://github.com/photoprism/photoprism/issues/5062)）；旧估计删不掉（[#3232](https://github.com/photoprism/photoprism/issues/3232)） | 限同一成员、同一设备；有开关和一键清除 |
| 定不出住处时，把拍摄天数最多的点当永久住处 | Ente（[homes.rs](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/rust/crates/photos/src/memories/trips/v3/homes.rs)） | 我们的 5 天图库套用后，会把出行城市当家（推断） | 用 NAS 城市作默认，再不行出中性的多日故事 |
| 旧行程检测：离家 10 km、≥20 张、≥2 天 | Ente（已淘汰） | 漏掉周末、短途、自驾、搬家前后，还把在家当出行（[PR #14444](https://github.com/ente-io/ente/pull/14444)） | 换成 v3 的思路 |
| 过滤只在部分召回路径上生效 | Ente：按相册名排除截图、聊天软件等“垃圾相册”，只用在那年今日（[memory_sources.dart](https://github.com/ente-io/ente/blob/1f189b570db634a3abc3bf76f0bf9c397be92bb9/mobile/apps/photos/lib/services/memories/memory_sources.dart)） | 同一张截图在别的类型里照样出现（推断） | 过滤和屏蔽放统一出口；Google 宁可停用执行不了屏蔽的本地回忆 |
| 切事件之前不剔除截图 | LibrePhotos：事件只排除没时间的照片，36 小时链式切分（[auto_albums.py](https://github.com/LibrePhotos/librephotos/blob/dev/apps/backend/api/albums/auto_albums.py)） | 截图会把两段出行“桥接”成一个事件（推断） | S3 判出的截图、文档和时间未知的照片，在 R1 切分前剔除 |
| 年度回顾默认推送、套派对模板 | Facebook Year in Review（2014） | 用户当年去世女儿的照片以派对风格出现在信息流里，作者称之为“无意的算法残忍”，并建议先问再展示、尊重“永不”（[meyerweb.com](https://meyerweb.com/eric/thoughts/2014/12/24/inadvertent-algorithmic-cruelty/)） | 年度精选只放预览、不推送，可选“以后再问 / 永不” |
| 每天随便取 20 张 | Immich | 一天照片多时，取哪 20 张由数据库扫描顺序决定（推断） | 我们已有 K1 + MMR，不需要改 |

还有几样不是坑，但也不适合我们。苹果的封面参考“标志性场景”热度，靠的是数百万台设备的差分隐私统计：450 万个“位置-类别”对，最小 cohort 15 万；苹果自己也承认，只靠本地差分隐私的噪声太大，只能发现最显著的信号（[Apple 差分隐私](https://machinelearning.apple.com/research/scenes-differential-privacy)）。一台家用 NAS 没有这种数据。Nextcloud Memories 的地点用行政边界多边形做点在多边形内查询，只支持 MySQL、MariaDB 和 Postgres，不支持 SQLite（[Places.php](https://github.com/pulsejet/memories/blob/master/lib/Service/Places.php)）。我们的 Catalog 是 SQLite，继续用 GeoNames 找最近的地点就行，Immich 也是这么做的（[map.repository.ts](https://github.com/immich-app/immich/blob/v3.4.2/server/src/repositories/map.repository.ts#L154-L210)）。“一句话生成回忆”是苹果、Samsung、Gemini 都在做的方向（[Apple Newsroom](https://www.apple.com/newsroom/2024/06/introducing-apple-intelligence-for-iphone-ipad-and-mac/)），但它依赖前面的底座和屏蔽都做好，排在后面。真要做时，借 Samsung 的“匹配不到 5 张就不生成”当护栏。

## 还没查清的地方

**资料里没有的。** 苹果和谷歌都没有公开回忆的打分排序、冷却规则、常住地和行程的判定方法，也没有公开怎么处理扫描的老照片、被聊天软件去掉 EXIF 的副本。Ente 的离线城市库 `LocationIndex` 用的是什么数据、城市人口门槛多少，这次没读；Dart 时代（2025 到 2026-10）的旧阈值没有完整对照；三种特别回忆是否已经对外开放，也没核实。PhotoPrism 的轨迹插值公式（`Movement.EstimatePosition`）和“可信位置”的具体条件没展开。Immich 在 2 月 29 日的行为只是从代码推出来的，下一个 2 月 29 日是 2028 年。学术部分大多只看了摘要，比如旅行挖掘约 78% 的准确率（[Arase & Xie, ACM MM 2010](https://dl.acm.org/doi/pdf/10.1145/1873951.1873971)），实验设置没核对。Ente 的性能数字来自模拟器和 Mac 上的合成库，PR 自己也写了没在手机上跑过。国内手机厂商的“回忆 / 时光故事”这次没有查。

**要我们自己测的。** 有七件事要自己量。第一，时间来源链里每个来源的同日准确率，特别是 iPhone 编号插值。第二，补不回时间的 39 张里有多少会被 S3 判成截图或文档。第三，团队图库里 2 小时最近邻有多大比例来自别的设备。第四，Ente v3 式规则和旧 R5 在我们图库上各找出多少行程、误报多少，以及离家 10 km 和 50 km 哪个更合主人的判断。第五，importance 头在团队图库上的主人评判结果，以及按事件类型训练能不能提升。第六，团队图库每周能产生多少条反馈，决定 L1–L3 什么时候从影子运行转正。第七，G2 换小模型后真实性会掉多少。

## 结论

开源项目在“回忆”上真正有价值的，不是算法，而是它们踩坑后写进代码的规则：PhotoPrism 用优先级防止差时间覆盖好时间，LibrePhotos 宁可没有日期也不用文件时间，Ente 要求常住地“反复出现”，并让日历类回忆只捡剩下的照片。我们的六个短板里，有四个（时间、位置、行程、类型配比）恰好落在这些规则覆盖的地方。剩下两个（反馈学习、LLM 生成）连大厂都没公开做法，我们是在没人探过路的地方往前走。所以这两块的护栏只能靠自己：G4 规则检查、影子运行和样本量够的评测。

另一个值得注意的信号是：Ente 刚在 2026 年 11 月整体替换了行程检测器，Immich 维护者明确不打算做“花哨的回忆”。这说明“行程”和“丰富的回忆类型”在行业里也还没收敛。我们不必在 R5 上继续调参，直接换到 v3 的思路、再用自己的图库定参数，更省力。在 P0 两条落地之前，团队图库上的“推得对吗”评测会同时测到数据缺口和推荐质量，结论要分开看。

## 关联

- [回忆方案（draft）](../specs/photo-memories.md)
- [离线实验报告](photo-memories-offline-experiment.md)
- [精读与新玩法](photo-memories-feature-review.md)
- [团队图库主人评审分析](photo-memories-owner-review-2026-12.md)

# 相册回忆的精读与新玩法：参数多数站得住，新玩法借现有模块落地

> 状态：调研报告，2026-12-03 写成，接在开源借鉴调研之后；建议供方案参考，未全部采纳  
> 更新日期：2026-12-09（整理进仓库：只改格式、术语和隐私相关的句子，结论和数字未改）  
> 适用范围：相册“回忆 / 精选”各项参数的文献与开源依据、竞品版图、借现有模块（剪辑中心、墨水屏、大肥鱼、VNAS）的新玩法与路线图  
> 关联：[回忆方案（draft）](../specs/photo-memories.md)、[离线实验报告](photo-memories-offline-experiment.md)、[开源借鉴调研](photo-memories-prior-art.md)、[团队图库主人评审分析](photo-memories-owner-review-2026-12.md)

> **编号**：文中 R1–R7、S1–S7、K1–K5、V1–V2、L1–L3、G1–G5、E1–E4、I1–I3、D1–D4 是方案里 40 个选型点的编号（例如 R5 是出游识别，S3 是截图与文档过滤，K1 是照片分，G3 是标题生成），逐条含义见[离线实验报告](photo-memories-offline-experiment.md)里的对照表；P0–P3 是本报告给建议排的优先级，P0 最先做；文中“上一份报告”指[开源借鉴调研](photo-memories-prior-art.md)。“团队图库”指同事自愿上传到实验 NAS 的手机照片，本文只报汇总数字。

精读三十年的事件切分、选片、叙事和怀旧研究，再逐行读 Ente、Immich 周边项目和国内 NAS 的做法之后，结论是：我们回忆管线的骨架有依据。6 小时断档、内容规则不当边界触发、importance 头压过美学分、“VLM 描述 3 张 + 卡片 + 规则检查”的标题流程，都和文献结论同向。要动的集中在四处：行程与常住地（门槛、离家距离、没定位的日子），截图和证件从降权改成排除，推送频率和痛苦回忆的控制，以及评测口径——现在的 F1 0.34 对 0.34 和 Spearman 0.41 都还分不出好坏。逐项看，30 项参数里 **10 项被支持、11 项要改、3 项该推翻，另要补 4 条新规则、自己测 2 项**。竞品方面，国内外 NAS 普遍落后手机相册一代：只有极空间和绿联有成形的回忆入口，**没有一家 NAS 公开做了自动配乐的回忆视频**。我们在选片和标题算法上领先所有开源项目和 NAS，但产品里一个回忆功能都还没上线，控制项、家庭共享和年度回顾都落后。新玩法里最划算的是把回忆接到已有模块：家庭中心的纪念日、剪辑中心的回忆短片、墨水屏的每日一张，在 i3 上都能夜里跑完。VNAS 问相册、一句话建回忆、大肥鱼聊照片要排在屏蔽控制之后。2.5D 动效和 AI 生成画面风险高、收益小，放最后。儿童成长时间线受“不使用涉及未成年人的敏感数据”约束，不做。顺序上，在上一份报告的 P0 里加一条“评测口径”；P1 先上控制，再开新的展示面。

> **读法**：带链接的说法来自论文、源码、官方文档、PR 或产品页原文；标“（推断）”的是调研笔记或我根据资料推出来的，没有实测；标“（估计）”的是对我们硬件能不能做的判断，上线前要量；标“（我们的数据）”的是写作当周（2026-12 第一周）团队图库或开发机上的实测。只读到摘要或搜索摘要的，句中注明。版本锚点：Ente 主干提交 `81fc8d4`（2026-12-03，回忆代码和上一份报告用的 `1f189b5` 相同），Immich v3.4.2，Noodle Gallery 提交 `e7b3b79b`；GitHub 星数取自 2026-12-03。“上一份报告”指[相册回忆的开源借鉴](photo-memories-prior-art.md)，它的 8 条建议这次逐条复核，结果在第 1 节和第 5 节。

## 1. 一页结论：30 项参数里 10 项站得住，3 项该推翻

下表按第 2 节的顺序排。“判断”只有五种：支持（不改）、修改、推翻、新增（现在没有、该加的规则）、待测（资料不够，要自己量）。

| 参数（现值） | 判断 | 主要依据 | 要做的改动 |
|---|---|---|---|
| R1 断档 6 小时 | 支持 | 没有论文直测 6 小时；它落在 PhotoBench 的自适应 4 小时（[arXiv 2603.01493](https://arxiv.org/abs/2603.01493)）、immich-memories 的“6 小时内算同一段”（[moments-and-stories.md](https://github.com/sam-dumont/immich-memories/blob/main/docs-site/docs/reference/selection-internals/moments-and-stories.md)）和荣耀的 12 小时（[荣耀支持](https://www.honor.com/cn/support/content/zh-cn00408642/)）之间 | 不改 |
| R1 04:00 换日 | 支持 | Immich、Ente 都按拍摄地当地日期分天 | 前提是时区对，见 2.5 |
| R1 内容变化规则当边界 | 推翻 | 去掉视觉分数，F1 只从 37.8 降到 36.5（[Bosselut, ACL 2016](https://aclanthology.org/P16-1167.pdf)）；纯画面方法排第 4（[Gozali 2012](https://www.comp.nus.edu.sg/~kanmy/papers/icmew2012-gozali.pdf)） | 只在时间缺失或时间组太大时细分 |
| R1 ≥6 张 | 修改 | 切分和成故事是两回事：PhotoBench 每事件 ≥3 张；荣耀去重后多于 10 张才成回忆 | 事件 ≥3 张；故事去重后 ≥6 张，重度用户上浮 |
| R1 用精确 F1 比两条规则 | 修改 | 两位标注者精确边界一致率只有 56.9%（[Bosselut](https://aclanthology.org/P16-1167.pdf)） | 加容差 F1、Pr_error、第二标注人 |
| R5 常住地 ≥15% 定位天 | 修改 | “不同天数”判据最接近普查（[Vanhoof 2018](https://arxiv.org/abs/1809.07567)），但照片数据偏向旅行（[Bojic 2015](https://arxiv.org/abs/1510.03715)） | 加跨度 ≥90 天、反复回来 |
| R5 离家 >10 km | 修改 | 文献没有标准；Ente 50 km 加城市圈，immich-memories 10 km | 分两档：10–50 km 近郊，≥50 km 旅行 |
| R5 ≥20 张且 ≥2 天 | 推翻 | 和 Ente 淘汰的旧检测器同款，漏周末和一日游（[PR #14444](https://github.com/ente/ente/pull/14444)） | 过夜 ≥10 张、一日 ≥15 张 |
| 没定位的天 | 新增 | Ente 只用定位天当分母，评审指出会把亲戚家判成住处，至今没修（[PR #14444](https://github.com/ente/ente/pull/14444)） | 记“位置未知”，进分母，不算在家 |
| 位置估计 2 小时邻居 | 支持 | 个人图库位置传播的比较里，24 小时窗口偏宽（[Andrade 2014](https://www.scitepress.org/Papers/2014/48950/48950.pdf)） | 只在同一事件内传播 |
| 连拍 ≤30 秒且 cos ≥0.97 | 支持 | 落在荣耀 15 秒、Noodle 2 分钟、immich-memories 300 秒加哈希之间 | 连拍内挑哪张用清晰度和睁眼 |
| S3 截图降权 | 推翻 | 为“备忘”拍的照片回忆不鲜明（[Memory Studies 2021](https://doi.org/10.1177/17506980211044712)，只读到摘要）；Ente Rewind 只让截图补空位（[PR #14465](https://github.com/ente/ente/pull/14465)） | 改排除，再加证件和银行卡排除 |
| R3 命名人物和宠物 | 修改 | Ente 人物时间线要求人脸边长 ≥128 像素（[memory_lane_service.dart](https://github.com/ente/ente/blob/81fc8d4c9b3fd87f28a85ecf2d254aae024a4e09/mobile/apps/photos/lib/services/memory_lane/memory_lane_service.dart)） | 加人脸尺寸下限；不建儿童人物 |
| K1 importance 占 .40、不用美学分 | 支持 | CUFED：美学模型 MAP@5% 0.139，随机 0.122（[CVPR 2016](https://openaccess.thecvf.com/content_cvpr_2016/papers/Wang_Event-Specific_Image_Importance_CVPR_2016_paper.pdf)） | 加事件类型输入 |
| importance 的 Spearman 0.41 | 修改 | CUFED、PETA 的 0.40 是“评分者分组对分组”，口径不同 | 按 CUFED 口径重算，报 MAP@5% |
| K1 清晰度 .10 | 修改 | 清晰度按簇内 z 分数调整比独立打分好（[Kuzovkin 2017](https://diglib.eg.org/bitstream/handle/10.2312/cae2017a06/a06-C30-kuzovkin.pdf)） | 在事件内标准化 |
| K1 人物 .30 | 待测 | 人脸热图让海滩 MAP@5% +0.051、博物馆 −0.010（[CVPR 2016](https://openaccess.thecvf.com/content_cvpr_2016/papers/Wang_Event-Specific_Image_Importance_CVPR_2016_paper.pdf)） | 测完按事件类型调 |
| K1 反馈 .10 与 L1–L3 | 修改 | 用点赞、评论多少定义“好回忆”适得其反（[Pinter, CSCW 2019](https://par.nsf.gov/servlets/purl/10179308)） | 反馈落在类型和理由上，先影子运行 |
| V1 MMR λ=0.7 | 支持 | 覆盖面不宜压过相关性（[Ceroni, ICMR 2015](https://doi.org/10.1145/2671188.2749372)，只读到摘要） | 不改 |
| V1 每个时间桶先取一张 | 修改 | 同一篇：硬性“每簇一张”过分强调覆盖 | 改软约束，做对照 |
| V1 6–20 张 | 支持 | Ente 时间类选 10 张，Noodle 行程 7–10 张，VIST 故事至少选 5 张 | 近重复只放宽“相似”，不放宽连拍 |
| G2–G3 描述 3 张、按卡片写标题 | 支持 | 逐张描述直接交给 LLM 会编（[Ning 2023](https://arxiv.org/abs/2305.12943)）；只给描述的基线不比看图差（[AlbumBench](https://openaccess.thecvf.com/content/CVPR2026/papers/Huang_Beyond_Single_Images_A_Comprehensive_Benchmark_for_Album-Level_Vision-Language_Understanding_CVPR_2026_paper.pdf)） | 不改 |
| G4 规则检查 | 修改 | 系统能写出看似合理的摘要，证据引用很差（[PAL-Bench](https://arxiv.org/abs/2606.16175)，只读到摘要） | 从黑名单改成“每个实词有出处” |
| 时区 | 新增 | Exif 2016 年才有时区字段（[ExifTool](https://exiftool.org/TagNames/EXIF.html)）；画面查不出 1 小时偏差（[Padilha](https://arxiv.org/abs/2103.04736)） | 偏移量 → GPS 查时区 → 同设备前后 |
| R2 那年今日精确日期 | 修改 | Ente、Noodle 都要求至少 2 个年份 | ≥2 个年份；时区未知的照片不参加 |
| R4 主题（校准过的 AI 标签） | 支持 | Ente 主题冷却也是 30 天；Noodle 主题按月轮换（[theme.catalog.ts](https://github.com/open-noodle/gallery/blob/e7b3b79b795bbd9366ddc7e49e3847c55187e30d/server/src/gallery/services/memory-rules/theme.catalog.ts)） | 加按月轮换；去掉以儿童为对象的主题 |
| V2 每人每天 ≤3 条 | 支持（限应用内） | Noodle 每天上限 6 条（[rule-memory.service.ts](https://github.com/open-noodle/gallery/blob/e7b3b79b795bbd9366ddc7e49e3847c55187e30d/server/src/gallery/services/rule-memory.service.ts)） | 不改 |
| 主动推送频率 | 新增 | 每月随机 4–5 张被 3 个家庭长期接受（[Photobox, CHI 2014](https://doi.org/10.1145/2556288.2557178)，只读到摘要） | 默认每周 1–2 条，晚上，可调 |
| V2 冷却 7/60/21/30 天 | 待测 | Ente：主题 30、人物 48、行程 120 天 | 逐类对照 |
| 类型之间的排序 | 新增 | Noodle：那年今日永远超不过规则回忆 | 先按类型档次，再按分数 |

**上一份报告的 8 条建议，这次没有推翻任何一条。** 改动在四处。P1-3 行程要避开 Ente v3 两个评审指出、至今没修的坑，其中一个正好踩在我们 43% 无 GPS 的数据上。P2-6 的“近重复不够就放宽”要收窄到“相似但不是连拍”。反馈学习从照片级改成类型级。P2-8 的评测要前移到 P0，因为不换尺子，后面所有“改前改后”的比较都看不出差别。另外，P1-5 的屏蔽控制从 P1 第三位提到第一位：新玩法里的墨水屏、大肥鱼、回忆短片，都是会把照片主动放到人面前的展示面。

**新玩法按“复用已有模块、CPU 能跑、风险可控”排序。** P1：家庭中心的纪念日回忆、上周和上月回顾、墨水屏每日一张、剪辑中心的回忆短片，以及 12 月的“2026 年度回顾”预览。团队图库大多是今年的照片，年度回顾是现在唯一素材充足的大类型。P2：一张事件摘要表，以及建在它上面的 VNAS 问相册、一句话建回忆、大肥鱼聊照片；跨成员共同回忆；节气和节日回忆；行程地图。P3：2.5D 动效、语音旁白、相册书、故地重游。不做：儿童成长时间线和宝宝合集（未成年人约束），AI 改图、换脸、让照片里的人动起来说话（虚假记忆风险）。

## 2. 参数逐项论证

### 2.1 事件切分：6 小时站得住，0.34 对 0.34 是尺子的问题

**依据。** 三十年的文献里，时间间隔一直是最强的信号。PhotoTOC 把“比前后各 10 个间隔的几何平均长 17 倍”的间隔当边界，只在时间组超过 23 张、或时间缺失和明显坏掉时，才用颜色直方图细分（[PhotoTOC 技术报告](https://www.microsoft.com/en-us/research/wp-content/uploads/2002/02/tr-2002-17.pdf)）。Gozali 等在 28 个单事件照片流（5,188 张）上做了比较：**PhotoTOC 的自适应阈值反而不如固定阈值**；只看画面的方法排第 4，因为同一事件里的照片太像（[Gozali 2012](https://www.comp.nus.edu.sg/~kanmy/papers/icmew2012-gozali.pdf)）。Bosselut 等在 Flickr 婚礼相册上切子事件，去掉视觉分数，F1 只从 37.8 降到 36.5（[ACL 2016](https://aclanthology.org/P16-1167.pdf)）。所以我们的内容变化规则没赢过 1 小时断档，在文献里是常态，不是实现出了问题。

6 小时没有论文直接测过，但周围的参照都在附近。Graham 等在每段内按 6–24 小时找离群间隔（二手转述，未核对原文，[DOI](https://doi.org/10.1145/544220.544301)）。PhotoBench 造基准时用自适应 4 小时窗口、每个事件至少 3 张（[arXiv 2603.01493](https://arxiv.org/abs/2603.01493)），这是造数据的规则，不是评测结论。immich-memories 把“同一日历日，或距上一时刻 6 小时内”算同一段（[moments-and-stories.md](https://github.com/sam-dumont/immich-memories/blob/main/docs-site/docs/reference/selection-internals/moments-and-stories.md)）。荣耀在常住地按 12 小时、在外地按 48 小时聚类（[荣耀支持](https://www.honor.com/cn/support/content/zh-cn00408642/)）。

0.34 这个数要放在人的一致性旁边看。Bosselut 的数据里，两位标注者精确边界的一致率只有 **56.9%**，允许错开 2 张时是 77.5%；最好的模型精确 F1 是 37.8，容差 F1 是 57.5（[ACL 2016](https://aclanthology.org/P16-1167.pdf)）。我们的 0.34 在同一量级。用精确边界 F1 比两条规则，差别会被标注噪声淹没。

张数门槛也要拆开看。切出一个事件和把它做成一条故事，是两件事。PhotoBench 每事件 ≥3 张；Samsung 一句话建故事要至少 5 张符合条件的照片（[Samsung 支持](https://www.samsung.com/ae/support/mobile-devices/why-wont-my-story-generate-with-the-sentences-i-entered-in-one-ui-7s-gallery)）；荣耀要求去重后多于 10 张。immich-memories 判断“值得单独成故事”时，门槛随用户浮动：当天拍摄量要达到“本人中位拍摄日的 4 倍或 75 分位，取高者”（[moments-and-stories.md](https://github.com/sam-dumont/immich-memories/blob/main/docs-site/docs/reference/selection-internals/moments-and-stories.md)）。Gargi 发现每个人的拍摄节奏是分形的，因人而异（[ACM MIR 2003](https://doi.org/10.1145/973264.973273)，只读到摘要）。

**结论和改动。** 保留 6 小时断档和 04:00 换日，换日按拍摄地钟面时间算（见 2.5）。内容规则不再当边界触发，改成两种情况下的细分器：一是时间缺失或明显坏掉，二是一个时间组超过一定张数。张数先用 PhotoTOC 的 23 张试（推断）。

“≥6 张”拆成两层。切分阶段，事件 ≥3 张就保留，留给 VNAS 问答、年度回顾和事件摘要用。出故事时，要求去重后 ≥6 张；重度用户再按自己的拍摄量上浮，比如取 6 和“本人日拍摄量的 75 分位”中较大的那个（推断，系数待定）。GPS 只做辅助：同一时间段内相邻两张相距超过某个距离，就强制切开。读到的论文都没有量化 GPS 能带来多少提升（推断）。

**怎么验证。** 评测同时报三项：精确 F1、±2 张（或 ±30 分钟）的容差 F1、Pr_error（漏切率和误切率的平均）。在验证库里请第二个人独立标一部分，算出人和人的一致率，当作上限。Gozali 认为漏切比多切更糟，因为多切只要删掉一个边界。所以两条规则 F1 打平时，选漏切少的那条。

### 2.2 行程与常住地：跟 Ente v3 走，但避开它没修的两个坑

**依据：Ente v3 的完整规则。** 上一份报告已经建议换成 Ente v3 的思路。这次逐行读了代码，补三点。

第一，v3 判“家”看时间结构，不看照片多少。自己的定位照片先按 0.6 km 聚类，1.5 km 内传递合并。某一类要在前后 182 天窗口里有至少 6 个拍摄日、首末跨度 ≥90 天，并且前后 365 天内至少有 3 段连续拍摄（或一段 ≥90 天），才算常驻点。它的拍摄日占窗口内全部定位拍摄日 ≥20%，才算住处（[homes.rs](https://github.com/ente/ente/blob/81fc8d4c9b3fd87f28a85ecf2d254aae024a4e09/rust/crates/photos/src/memories/trips/v3/homes.rs)）。切行程是 8 道筛子：并入共享照片，≥10 张，去掉 25 km 内半年去 ≥4 次的常去地点，超过 30 天的按国家切段，过夜 ≥10 张、一日游 ≥15 张，剪掉出国行程首尾的本国照片，剪掉首尾零星照片，最后再判一次（[trips/v3/mod.rs](https://github.com/ente/ente/blob/81fc8d4c9b3fd87f28a85ecf2d254aae024a4e09/rust/crates/photos/src/memories/trips/v3/mod.rs)）。

第二，这套规则有两个 PR 评审里指出、到现在还没修的坑（[PR #14444 评审](https://github.com/ente/ente/pull/14444)）。一是住处占比的分母只算有定位的天。照片大量没有 GPS 时，亲戚家可能被判成住处。二是先按“≥10 张”过滤，再数常去次数。前三次去某地都不到 10 张、第四次拍得多，第四次就会被当成行程。**我们团队图库 43% 的照片没有 GPS**（我们的数据），第一个坑正好踩中。

第三，Ente 没有人工标注的准确率。它的评测靠两样：一是真实库离线回放的产品指标，比如“屏幕上没有行程的天数”从 120 降到 0、同名行程同屏从 4 降到 0（[PR #14575](https://github.com/ente/ente/pull/14575)）；二是约 40 条按场景命名的合成库单测，测试名本身就是规格，比如“周末、远的一日游和轻量出行算，附近小镇不算”“每隔几周去的地方不算行程，每年去一次的算”（[trips/v3/mod.rs 测试](https://github.com/ente/ente/blob/81fc8d4c9b3fd87f28a85ecf2d254aae024a4e09/rust/crates/photos/src/memories/trips/v3/mod.rs)）。

**依据：文献和其他项目。** Vanhoof 等用 1800 万用户的通话记录比较 5 种“家”的判据：**判据选择会改变最多约 40% 用户的家**，“活跃的不同天数”和人口普查最接近（[arXiv 1809.07567](https://arxiv.org/abs/1809.07567)）。我们的“±6 个月内占定位天 ≥15%”正是这一类，方向对。Bojic 等指出照片数据偏向旅行：Flickr 上不同判据给出的家相差 10%–20%，银行刷卡数据只差 1%–9%；Flickr 用户的中位回转半径只有 2.25 km（[arXiv 1510.03715](https://arxiv.org/abs/1510.03715)）。所以对只在出游时拍照的人，一次 10 天、天天拍的旅行就能超过 15%。

离家多远算出行，文献没有标准答案，各家取值也不同。Ente v3 用 50 km，再加“不在同一城市圈”（[trips/v3/mod.rs](https://github.com/ente/ente/blob/81fc8d4c9b3fd87f28a85ecf2d254aae024a4e09/rust/crates/photos/src/memories/trips/v3/mod.rs)）。immich-memories 用离用户手动配置的家 10 km，并明说“没有家，就没有外出”（[moments-and-stories.md](https://github.com/sam-dumont/immich-memories/blob/main/docs-site/docs/reference/selection-internals/moments-and-stories.md)）。Noodle Gallery 用“城市不同或国家不同”；它用周年前 90 天的照片推断家，第二名城市的照片数达到第一名的 1/1.25 时，认为家不明确，直接放弃（[trip-anniversary.rule.ts](https://github.com/open-noodle/gallery/blob/e7b3b79b795bbd9366ddc7e49e3847c55187e30d/server/src/gallery/services/memory-rules/trip-anniversary.rule.ts)）。缺 GPS 的照片，Andrade 等比较了时间最近邻、t_max 内传播和轨迹插值，结论是精确率和召回率此消彼长；24 小时的传播窗口偏宽（[ICEIS 2014](https://www.scitepress.org/Papers/2014/48950/48950.pdf)）。

**结论和改动。** 上一份报告 P1-3 的方向确认，补四处。

一，住处占比的分母改成“所有拍摄时间可信的天”。没定位的天记作“位置未知”，既不算在家，也不算外出（推断，依据是 Ente 评审意见和 Vanhoof 关于“结果对观察时长敏感”的结论）。

二，常去地点先数次数，再按张数过滤，把 Ente 的第二个坑修掉。

三，距离分两档。10–50 km 出“近郊出游 / 周末”类故事；≥50 km 且不在同一城市圈，才叫“旅行”。两个阈值用主人标注的行程画 ROC 曲线来定（推断）。

四，家的来源按可信度排：成员手动设的家或 NAS 所在城市，高于满足“跨度 ≥90 天、反复回来”的推断，再往下是“未知”。家未知时只出中性的“在某市的 N 天”，不出“旅行”。三个项目各给了这条的一部分：immich-memories 要求手动设家，Noodle 判不清就放弃，Ente 兜底成永久住处（上一份报告已说明后者不能照搬）。

团队图库为什么只在一个图库里找到行程，这次也有了解释：图库大多是 2026 年的短跨度，任何要求“跨度 ≥90 天”的常住地规则都定不出家（推断）。所以短图库的行程召回，全靠“手动设家或 NAS 城市”这一档。

**怎么验证。** 把 Ente 那约 40 条测试名翻成 Go 的表驱动用例，用合成坐标造库，不用任何真实照片的地点。旧 R5 和新规则在所有图库上并排跑，主人逐条判“这是不是一次出行”。在团队图库上分别跑“分母含 / 不含没定位的天”，看住处判定变了多少。换算法时，冷却日志照 Ente 的办法迁移：日期区间重叠、且中心相距不到 50 km，就认成同一次行程，免得刚推过的行程换了边界又推一遍（[surface.rs](https://github.com/ente/ente/blob/81fc8d4c9b3fd87f28a85ecf2d254aae024a4e09/rust/crates/photos/src/memories/trips/surface.rs)）。

### 2.3 选片：importance 头有依据，Spearman 0.41 还不是天花板

**依据：重要性研究。** CUFED 原始论文发表在 CVPR 2016。5 名标注者随机分成 2 人和 3 人两组，两组的 Spearman 是 **0.40**。在 MAP@5% 上：随机 0.122，**美学模型 0.139**，通用特征加浅层模型（Pre-SVM）0.252，5 模型集成 0.305，留出的人类 0.328（[CVPR 2016](https://openaccess.thecvf.com/content_cvpr_2016/papers/Wang_Event-Specific_Image_Importance_CVPR_2016_paper.pdf)）。美学只比随机高 0.017，作者认为它“不是很重要的判据”。不知道事件类型的同结构网络，MAP 低约 4 个点。BMVC 2017 先预测事件类型再精选，MAP@5% 从 0.280 提到 0.302，用真实类型是 0.309，**补回了 62%–79% 的差距**（[arXiv 1707.05911](https://arxiv.org/abs/1707.05911)）。PETA 报告人类 Spearman 0.40，注意力模型 0.374（[arXiv 2109.12499](https://arxiv.org/abs/2109.12499)）。

人脸的作用因事件而异。CUFED 加入“重要的人在相册里出现得更多”的人脸热图后，海滩旅行 MAP@5% 提高 0.051，博物馆反而降 0.010（[CVPR 2016](https://openaccess.thecvf.com/content_cvpr_2016/papers/Wang_Event-Specific_Image_Importance_CVPR_2016_paper.pdf)）。连拍里挑一张是另一个问题：在人意见较一致的照片对上，专门的成对模型猜中 73%，最好的通用分数只有 57%（[Chang, SIGGRAPH 2016](https://gfx.cs.princeton.edu/pubs/Chang_2016_ATF/chang2016-triage-preprint.pdf)）。清晰度按簇内 z 分数调整，比独立打分更接近人的取舍（[Kuzovkin 2017](https://diglib.eg.org/bitstream/handle/10.2312/cae2017a06/a06-C30-kuzovkin.pdf)）。Ceroni 等认为“先聚类再每簇挑一张”过分强调覆盖面（[ICMR 2015](https://doi.org/10.1145/2671188.2749372)，只读到摘要）。AlbumBench 显示，Qwen3-VL-8B 在相册分组任务里重复分配 65.89%、漏分 21.51%；只给描述的 Gemini 基线选图 F1 0.703，直接看图的 Gemini-2.5-Pro 是 0.677（[CVPR 2026](https://openaccess.thecvf.com/content/CVPR2026/papers/Huang_Beyond_Single_Images_A_Comprehensive_Benchmark_for_Album-Level_Vision-Language_Understanding_CVPR_2026_paper.pdf)）。

**依据：开源实现。** 关于“近重复太多、故事凑不满”，两个项目的做法相反。Ente 选片器只在“剩余候选多于目标张数”时才查近重复，10 分钟间隔永远不放宽（[selector.rs](https://github.com/ente/ente/blob/81fc8d4c9b3fd87f28a85ecf2d254aae024a4e09/rust/crates/photos/src/memories/selector.rs)），宁可放进相似照片，也不让回忆变短。immich-memories 的原则是“Short beats a guess”：素材不够就把片子做短，不硬凑。它在一个时刻里挑代表帧，依次看收藏、会不会动、认出的人多不多、人是否完整、有没有模糊或过暗的警告、是不是连拍中间那张（[picking-shots.md](https://github.com/sam-dumont/immich-memories/blob/main/docs-site/docs/reference/selection-internals/picking-shots.md)）。Ente 的人物时间线 Memory Lane 要求人脸边长 ≥128 像素，优先质量分 ≥0.8 的脸（[memory_lane_service.dart](https://github.com/ente/ente/blob/81fc8d4c9b3fd87f28a85ecf2d254aae024a4e09/mobile/apps/photos/lib/services/memory_lane/memory_lane_service.dart)）。

**结论和改动。** K1 里 importance 占 .40、不放美学分，有依据。NDCG 0.694 对 0.557（我们的数据）和 CUFED 的方向一致。我们用 768 维通用向量加线性头，相当于论文里的 Pre-SVM 一类，和端到端模型之间还有约 0.05 MAP@5% 的空间（推断）。

Spearman 0.41 不能说成“已经到人类水平”。CUFED 和 PETA 的 0.40 是“2 人平均对 3 人平均”；我们如果算的是“模型对 5 人平均”，口径不同。按 Spearman–Brown 公式粗算，5 人平均的信度约 0.57，模型能达到的上限约 0.75（推断，调研笔记的估算）。所以还有空间。

具体改六处。一，加事件类型：用 EmbeddingGemma 的文本向量对 CUFED 的 23 类事件做零样本分类，作为 importance 头的输入，或分类型训练几个头（推断）。要注意 CUFED 是 Flickr 上主动分享过的相册，相机胶卷里有截图、证件、重复照片，识别准确率会更低。二，人物权重 .30 先不动，测完再按事件类型调（待测）。三，清晰度改成事件内的 z 分数。四，连拍去重之后，连拍内挑哪一张用清晰度和睁眼，不用 importance，因为通用分数在同一组里分不开（Chang）。五，时间桶从“每桶先取一张”改成软约束：同一个桶的第二张起降权（推断）。六，近重复放宽取 Ente 和 immich-memories 的中间：只放宽“相似但不是连拍”的照片（cos 0.97 以下）；连拍规则（≤30 秒且 cos ≥0.97）永不放宽；放宽后仍不足 6 张，就不出这条故事（推断）。

R3 人物故事加 Memory Lane 的人脸尺寸下限，太小的脸不算“有这个人”。VLM 不参与挑图，只描述已经选中的照片，AlbumBench 支持这个分工。

**怎么验证。** 在 CUFED 测试集（479 个相册）上算我们的头的 MAP@5% 和 MAP@10%，和论文的 Pre-SVM 0.252、集成 0.305、人类 0.328 放在一张表里。Spearman 写明是“每个相册算一次再平均”还是“全部照片混在一起算”，并按 CUFED 的分组法算一遍人类基线。事件类型零样本分类在 CUFED 上报准确率，再看加进去后 MAP 提高多少。时间桶软约束和硬约束做对照，指标用“人选的 Top-k 有几张被选中”。

### 2.4 标题与叙事：设计对准了已知的失败点，检查要从黑名单改成溯源

**依据。** VIST 从一开始就发现，“故事”和“逐张描述”是两种语言。描述常用“人、站着”，故事常用“去了、决定、玩得很开心”这类动作和评价词；BLEU、METEOR 和人工判断的相关只有约 0.08 和 0.20（[VIST, NAACL 2016](https://arxiv.org/abs/1604.03968)）。Ning 等把逐张描述直接交给 GPT-3.5 写故事，**“常常出现和图片矛盾的幻觉”**：描述“不知道故事”，信息不全，LLM 就用想象补；他们的迭代法提高了忠实度，却降低了连贯（[arXiv 2305.12943](https://arxiv.org/abs/2305.12943)）。PAL-Bench 发现，各类系统能写出看似合理的画像摘要，但证据引用和反复出现的人物身份都做得差（[arXiv 2606.16175](https://arxiv.org/abs/2606.16175)，只读到摘要）。GROOViST 专门量故事里的名词短语有没有落在图片实体上（[arXiv 2310.17770](https://arxiv.org/abs/2310.17770)）。StoryReasoning 把视觉故事的幻觉分成物体、属性、关系、环境细节四类（[arXiv 2505.10292](https://arxiv.org/pdf/2505.10292)）。用户这边，Pensieve 91 人用了 5 个月，人们对照片提示的回应偏向“什么时候、在哪、和谁”，而不是讲故事（[CHI 2010](https://doi.org/10.1145/1753326.1753635)，只读到摘要）。

产品这边没人走得这么远。Ente 回忆相关的代码、PR 和讨论里，没有搜到 LLM 写标题的计划（[GitHub 搜索](https://github.com/ente/ente/issues?q=memories+LLM)）。immich-memories 默认用应用自己的模板标题，模型写的标题是实验性的可选项（[README](https://github.com/sam-dumont/immich-memories/blob/main/README.md)）。Google 2023 年把“Help me title”放在 Labs 实验里（[Google Blog 2023-08](https://blog.google/products/photos/google-photos-memories-view/)）。

**结论和改动。** “VLM 描述 3 张 → LLM 按卡片写标题 → 规则检查”正对准 Ning 和 PAL-Bench 记录的失败模式，87/90 的真实率（我们的数据）说明方向对。就检索所及，在开源和 NAS 里，我们是唯一默认用本地 LLM 写回忆标题的（推断）。

三处可以低成本加强。一，让 LLM 输出“标题 + 每个实词来自卡片哪个字段”，G4 从“拒绝黑名单词”升级为“每个实词都要有出处”，相当于 GROOViST 思路的文字版（推断）。二，情绪词（开心、难忘、温馨）只有可验证的信号支持时才放行，比如节日日期或笑脸检测，否则用中性措辞。Lustig 等的受访者说，系统把苦乐参半的内容当成“开心”来呈现，最让人难受（[CHI'22](https://cmci.colorado.edu/idlab/assets/bibliography/pdf/Lustig2022.pdf)）。三，标题和副标题突出时间、地点、人物，少用文学化的句子（Pensieve）。

Ning 那种“知道故事的二次描述”要再跑一轮 VLM。按开发机上 20 秒一张算，3 张约多 1 分钟（估计；i3 上还没量）。只在夜间批处理里试，不进白天的路径。

**怎么验证。** 不用 BLEU 这类自动指标。人工评测分两项、分开记：一是借 VIST 的问题，“如果这是你的照片，你愿意用这个标题吗”；二是逐条核对标题里每个事实性说法对不对。把现有 90 条标题用“溯源检查”重跑一遍，数它多拦下了几条错的、又误拦了几条好的。

### 2.5 时间和时区：只能靠元数据，画面修不了 1 小时的错

**依据。** Exif 直到 2016 年的 2.31 版才有 OffsetTimeOriginal 等三个时区字段，之前的照片天生没有时区（[ExifTool 标签表](https://exiftool.org/TagNames/EXIF.html)）。画面帮不上忙。Padilha 等判断户外照片的时间戳有没有被改，偏移 1 小时或 1 个月时，**检出率不到 20%**（[arXiv 2103.04736](https://arxiv.org/abs/2103.04736)）。按画面给照片定年，平均误差约 7.3–7.5 年，只够分到年代（[Müller, ECIR 2017](https://link.springer.com/content/pdf/10.1007/978-3-319-56608-5_57.pdf)）。多设备的时钟偏差，MediaEval 的同步任务用“跨图库找近重复照片、取时间差的中位数”来估（[arXiv 1608.06770](https://arxiv.org/abs/1608.06770)）。开源这边，Immich 用 exiftool 推断时区，没有偏移量时用 GPS 经 geo-tz 查 IANA 时区（[metadata.repository.ts](https://github.com/immich-app/immich/blob/v3.4.2/server/src/repositories/metadata.repository.ts#L89-L114)）；Ente 的回忆按拍摄地钟面时间分日，EXIF 的偏移量校验后忽略（[PR #15008](https://github.com/ente-io/ente/pull/15008)）。

**结论和改动。** #855 的“时间未知、绝不用上传时间”被支持：画面恢复不了日期，更修不了时区。上一份报告 P0-1 的来源链之外，时区再单列一条链：OffsetTimeOriginal → 有 GPS 时用离线时区边界查 → 同一设备前后照片的时区 → 未知（推断）。04:00 换日和 R2 那年今日都按拍摄地钟面时间算。时区未知的照片不参加按日历日匹配的那年今日；事件切分时，按同一设备的连续性处理（推断）。

家庭成员的多台手机放进同一个 NAS 时，可以借 MediaEval 的办法：在同一事件里找跨设备的近重复照片，取时间差的中位数。偏差稳定在整小时附近，多半是时区设错了（推断）。扫描的老照片只能做“年代合集”，不进任何按日期的回忆。

**怎么验证。** 在团队图库上统计三个比例：有 OffsetTimeOriginal 的、没有偏移但有 GPS 可查时区的、两者都没有的。没找到研究给出消费者照片的时区缺失率，只能自己量。跨设备钟差在团队图库上量一次，看有没有整小时的偏差。再加两条回归用例：东八区凌晨 0–4 点的照片归前一天；跨时区出行时，傍晚的照片不进第二天（Immich #5877 踩过，见上一份报告）。

### 2.6 推送、排序与安全：应用内每天 3 条可以，主动推送降到每周一两条

**依据：回忆有益，频率宜低。** HCI 研究的共识是，不期而遇的回忆提示有价值。Echo 的三次部署共 44 人，技术辅助的回顾在四项心理学指标上改善了幸福感（[CHI 2013](https://doi.org/10.1145/2470654.2466137)，只读到摘要）。频率最接近的证据是 Photobox：**每月在随机时间打印 4–5 张**，3 个家庭用了 14 个月，态度从“沮丧”变成“接受”（[CHI 2014](https://doi.org/10.1145/2556288.2557178)，只读到摘要）。也不是人人想看：Android Authority 642 票的读者投票里，18% 很少看回忆，13% 从不看（[Android Authority](https://www.androidauthority.com/wrong-google-photos-memories-3517991/)）；Ente 用户抱怨更新后回忆占了 30% 屏幕（[Discussion #11555](https://github.com/ente/ente/discussions/11555)）。没有找到直接比较“每天、每周、每月推送”的研究。

**依据：伤害有实证。** Pinter 等访谈 19 人，**10 人在 Facebook“那年今天”里遇到过痛苦回忆**。内容表面上常是正面的，比如前妻夸“最好的丈夫”的旧留言；删帖也没删干净；多数人出事前不知道有这个算法。作者认为，用点赞、评论多少来定义“好回忆”会适得其反（[CSCW 2019](https://par.nsf.gov/servlets/purl/10179308)）。Lustig 等访谈 20 人，影响感受的是可预期性、观看场合和情感上的意义建构。受访者想看苦乐参半的内容，只是不想毫无预警地看到；没有一位知道 Facebook 能排除某些人和日期段。作者起初想“检测并移除敏感内容”，后来发现这和受访者的意愿不符（[CHI'22](https://cmci.colorado.edu/idlab/assets/bibliography/pdf/Lustig2022.pdf)）。他们的建议包括：把敏感内容放进单独的地方，等用户准备好再看；用户删内容后提示这些设置；不在早晨或工作时推；说明“为什么给你看这条”，让用户对选择依据反馈。生成式内容另有风险：CHI 2025 的预注册实验（200 人）里，“AI 改图再生成视频”组的错误回忆是对照组的 **2.05 倍**（[MIT Media Lab](https://www.media.mit.edu/publications/synthetic-human-memories/)）。

**依据：开源怎么排和怎么滤。** Noodle Gallery 每天最多出 6 条规则回忆，排序时“类型永远压过分数，那年今日永远超不过规则回忆”（[rule-memory.service.ts](https://github.com/open-noodle/gallery/blob/e7b3b79b795bbd9366ddc7e49e3847c55187e30d/server/src/gallery/services/rule-memory.service.ts)）。它按固定日子出：每月 1 日月度回顾，20 日人物同框，3、6、9、12 月 1 日季度回顾（[v5.5.0-rc.0](https://github.com/open-noodle/gallery/releases/tag/v5.5.0-rc.0)）；某地那年今日要求至少 2 个年份（[on-this-day-place.rule.ts](https://github.com/open-noodle/gallery/blob/e7b3b79b795bbd9366ddc7e49e3847c55187e30d/server/src/gallery/services/memory-rules/on-this-day-place.rule.ts)）。immich-memories 遇到身份证、护照机读码、校验位正确的银行卡号、“出生日期”字样就排除（[picking-shots.md](https://github.com/sam-dumont/immich-memories/blob/main/docs-site/docs/reference/selection-internals/picking-shots.md)）。Ente Rewind 让截图和聊天软件、下载目录里的图，只填自己照片用完后的空位（[PR #14465](https://github.com/ente/ente/pull/14465)）。

**结论和改动：排序和频率。** V2 的“每人每天 ≤3 条”当作应用内可见的上限，被支持。主动推送另定：默认每周 1–2 条，固定在晚上的一个时段，用户可调（推断，依据是 Photobox 和 Lustig）。排序先按类型档次、再按分数：事件、行程、人物在最上，主题其次，那年今日和时间类兜底。这直接对付模拟一年里 48 条那年今日对 5 条事件的问题（我们的数据）。月度回顾固定在每月 1 日出，可预期本身就是 Lustig 说的第一条（推断）。

R2 那年今日照上一份报告改成至少 2 个年份。R4 主题的 30 天冷却和 Ente 一致；再借 Noodle 按月轮换，让冬天多出雪景、夏天多出海边（推断）。主题表里以儿童为对象的类别（比如 Ente 表里的 BabySmiles、PlayfulKids）可以保留，但必须排在 S7 敏感照片拦截之后，孩子的敏感照片一律不进（[output.rs](https://github.com/ente/ente/blob/81fc8d4c9b3fd87f28a85ecf2d254aae024a4e09/rust/crates/photos/src/memories/output.rs)）。冷却的另外三类，对照 Ente 的人物 48 天、行程 120 天（常青行程 360 天）逐类复核；“显示了没打开”记作已展示（上一份报告）。

**结论和改动：过滤。** 截图、文档、收据从“降权”改成“排除”。上一份报告建议先量一下再决定，这次的证据已经够：苹果用专用分类器把收据和文档排除在回忆之外（[Apple 场景分析](https://machinelearning.apple.com/research/on-device-scene-analysis)），Ente Rewind 只让它们补空位，Memory Studies 的调查也说明“备忘”照片唤不起回忆。再借 immich-memories，用我们已有的 OCR 文本排除证件和银行卡：正则加校验位检查，几乎不花算力（推断）。裸露照片拦截保留。按约束，不按儿童身份或年龄挑图，不建儿童人物，评测集不放未成年人的照片。

**结论和改动：控制。** 上一份报告 P1-5 的“人 / 日期 / 地点 × 少一点 / 永不”被确认，再按 Lustig 的建议加四样（推断）。一是“抽屉”：放进抽屉的人、日期段、地点不主动推送，不上墨水屏，不进年度回顾，但在单独的入口里随时能看。二是每条回忆附一行“为什么给你看这条”，比如“3 年前的今天”“有你和某人”，反馈落在这条理由上。三是时段规则：早晨和工作时段只推风景和中性内容，人物类只在晚上或用户主动打开时出。四是用户在回忆里删照片、或移除整条回忆时，提示他可以屏蔽这个人或这段日期。

反馈学习 L1–L3 也要跟着改。Pinter 说用互动多少定义好回忆会适得其反，Lustig 建议让用户对选择依据反馈。所以 Thompson 采样的“臂”放在回忆类型和理由上（“那年今日”“人物”“行程”“主题”），不放在单张照片的打开率上。臂只有十来个，7–8 人的团队图库也攒得起样本（推断）。“收藏”和“移除”这种明确动作可以进 K1 的反馈项，“看了多久”不进。

**怎么验证。** 推送频率用日志定：先默认每周 1–2 条，记打开率和关掉推送的人数。屏蔽和抽屉沿用上一份报告的自动测试：注入后，所有生成路径上出现 0 次；再把墨水屏、大肥鱼、剪辑中心三条新路径加进去。证件排除用一组自己造的假证件图测召回，不用真实证件。

## 3. 竞品版图：NAS 落后手机一代，我们算法领先、上线为零

### NAS 厂商还停在往年今日和幻灯片

| 厂商 | 回忆入口 | 视频与配乐 | 精选与去重 | 控制 |
|---|---|---|---|---|
| 群晖 Synology Photos | 没有原生回忆（[产品页](https://www.synology.com/en-global/dsm/feature/photos)）；第三方付费套件 Today in Years 补那年今日，$29 买断（[todayinyears.com](https://todayinyears.com/)） | 无 | PDQ 指纹堆叠相似照片：只比 ±12 小时内，汉明距离 0–15 视为副本，指纹在手机上算（[群晖博客](https://blog.synology.com/photossimilar/)） | 无回忆控制 |
| 威联通 | 2026-11 的 QuONE App（安卓 beta）首页有 On This Day（[新闻稿](https://www.qnap.com/en/news/2026/qnap-introduces-quone-mobile-assistant-app-for-ai-powered-conversational-nas-management-and-on-the-go-access-to-photos-and-data)）；QuMagie 本体“在路线图上”（[社区帖](https://community.qnap.com/t/qumagie-feature-request-function-to-turn-on-memories-of-this-day-x-years-ago/2068)） | 无 | 未公开 | 未公开 |
| 绿联 | 用户自定日期规则的“回忆 / 纪念日相册”，可选农历、按年重复（[什么值得买](https://post.smzdm.com/p/a5o2z26x/)）；2026 年“回忆管家”只见搜索摘要 | 未公开 | AI 清理连拍和相似照片 | 未公开 |
| 极空间 | 往年今日；今日精选（按质量推荐，可关）（[升级公告转载](https://news.qq.com/rain/a/20250602A05PYS00)）；宝宝相册随机“精彩合集”自动幻灯片 | 幻灯片可配音乐，不是自动成片（[什么值得买](https://post.smzdm.com/p/a7g9v0e5)） | AI 质量打分；文件名加 MD5 去重 | 今日精选可关 |
| 飞牛 | 那年今日只是需求帖，官方回复“先记录”（[飞牛论坛](https://club.fnnas.com/forum.php?mod=viewthread&tid=68568)） | 只有幻灯片 | — | — |
| 铁威马 / 华芸 | 铁威马有儿童成长相册（[官网](https://www.terra-master.com/uk/terra-photos)）；华芸没有 | — | — | — |
| A-NAS（离线实验） | R1–R5 设计完，未上线 | 剪辑中心已能按音乐剪，没接回忆 | K1 学习式打分 + MMR、连拍去重 | 只有隐藏人物 |

国内 NAS 里，极空间最接近手机相册，而且卖点是孩子：一位评测作者说宝宝相册的“精彩合集”是他选这台 NAS 的主要原因（[什么值得买](https://post.smzdm.com/p/a7g9v0e5)）。群晖和威联通的用户长期拿 Google 的 On This Day 当参照，有人愿意花 $29 补上，说明“往年今日”是用户心里的底线功能（推断）。没有一家 NAS 公开回忆的 CPU 或 NPU 门槛。最值得注意的空白是：**七家 NAS 都没有文档说明会自动生成配乐的回忆视频**。

### 手机相册已经到“一句话成片”和“大模型年度回顾”

Google 的 2025 Recap 用 Gemini 给美国用户找“年度爱好和高光”，可以隐藏某人或某张后重新生成，结尾能跳到 CapCut 再编辑，12 月整月钉在合集页（[Google Blog](https://blog.google/products/photos/google-photos-2025-recap/)）。Apple 从 iOS 18.1 起可以用一句描述生成回忆影片，需要 iPhone 15 Pro 以上（[Apple Newsroom](https://www.apple.com/newsroom/2024/06/introducing-apple-intelligence-for-iphone-ipad-and-mac/)）；iOS 27 让任何相簿或选中的照片都能出幻灯片并存成视频（[MacRumors](https://www.macrumors.com/guide/ios-27-photos-app/)）。三星故事支持一句话生成，至少要 5 张符合条件的照片，也能整体关掉自动创建（[Samsung 支持](https://www.samsung.com/ae/support/mobile-devices/how-do-i-turn-off-automatic-story-creation-in-one-ui-7s-gallery/)）。

国产手机里，荣耀公开的规则最具体：去重后多于 10 张；拍摄相隔约 15 秒、地点 1 米内、内容相同算重复；常住地按 12 小时、外地按 48 小时聚类；只在熄屏充电、连 WLAN、电量高于 50% 时分析（[荣耀支持](https://www.honor.com/cn/support/content/zh-cn00408642/)）。它还能在播放时用 AI 生成背景音乐（需联网）（[荣耀支持](https://www.honor.com/cn/support/content/zh-cn15854345/)）。华为 HarmonyOS 6 的条件类似，可以删除单个回忆，页面上没有整体关闭的开关（[华为支持](https://consumer.huawei.com/cn/support/content/zh-cn16076667/)）。小米 2025-11 加了宠物影集（[IT之家](https://www.ithome.com/0/956/641.htm)，只见搜索摘要）；vivo、OPPO 没找到公开规则。

手机能把重活放在“熄屏充电”时，NAS 没有电量约束，可以夜里整库跑，这是 NAS 的天然优势（推断）。

### 社区项目：做计算的只有两个，其余都在做展示

| 项目 | 规模 | 做什么 | 关键逻辑 | 我们借什么 |
|---|---|---|---|---|
| Immich v3.4.2 核心 | — | 那年今日、生日 | 按类型开关的 PR 还没合并（[#32036](https://github.com/immich-app/immich/pull/32036)）；扩展交给 v3.0 的 Workflows 和 WASM 插件（[v3.0.0](https://github.com/immich-app/immich/releases/tag/v3.0.0)） | 核心只放低争议的规则 |
| Noodle Gallery（Immich 分支） | 788★ | 9 种规则回忆（[repo](https://github.com/open-noodle/gallery)） | 每天上限 6 条；类型压过分数；旅行周年用近 90 天推断家，判不清就放弃 | 类型档次排序；固定日子出月度回顾 |
| immich-memories | 56★，MIT | 把一段时间做成带标题和音乐的 MP4（[repo](https://github.com/sam-dumont/immich-memories)） | 时刻 10 分钟且 2 km、段 90 分钟、日内 6 小时；四层去重，没有一层让模型比图；证件排除；默认模板标题 | 证件排除；“宁短勿凑”；最低档 2 核 4 GiB 能跑 |
| Immich Kiosk / ImmichFrame | 1.8k★ / 2.5k★ | 浏览器或设备全屏相框（[Kiosk](https://github.com/damongolding/immich-kiosk)、[ImmichFrame](https://github.com/immichFrame/ImmichFrame)） | 调 Immich 的回忆接口再均匀随机；加“N 年前”文字 | 相框的验收项（见下） |
| immich-memories-notify | 134★ | 每天推送回忆，走 ntfy 或 Apprise（[repo](https://github.com/ismaildakrory/immich-memories-notify)） | 分时段优先级 | 推送通道参考 |
| schmelczer/frame | 0★，写得很细 | 六色墨水屏相框（[文章](https://schmelczer.dev/articles/frame-eink-photo-display/)） | 那年今日 25%、收藏 15%、近 30 天 30%、其他 30%；7 天不重复；横竖匹配权重 ×4；裁剪会切到头就换一张；Atkinson 抖动；0–7 点不刷、家里没人不刷 | 墨水屏选图规则 |
| InkyPi | 4.3k★ | 树莓派墨水屏插件框架（[repo](https://github.com/fatihak/InkyPi)） | 相册里随机一张 | — |
| Ente Rewind / Memory Lane | — | 年度回顾（内部开关）、人物跨年时间线（已对外） | Rewind 不用 LLM，靠人脸加图像向量对比查询文本（[Rewind 2025](https://ente.com/blog/rewind-2025/)）；ML 覆盖 90% 才出 ML 卡片（[state.rs](https://github.com/ente/ente/blob/81fc8d4c9b3fd87f28a85ecf2d254aae024a4e09/rust/crates/photos/src/rewind/state.rs)） | 年度回顾的门控和垃圾图规则 |

最热的三个周边项目（immich-power-tools 2.8k★、ImmichFrame 2.5k★、Kiosk 1.8k★）都不做回忆计算：power-tools 做人物和定位整理，后两个是展示层。真正做“生成回忆”的只有 2026 年的两个新项目：Noodle 在服务端做规则回忆，immich-memories 在离线批处理里做视频。相框类项目反复出现的需求可以直接当我们墨水屏的验收项：混合多个来源时公平抽样（Kiosk 的 [#944](https://github.com/damongolding/immich-kiosk/issues/944)）、“N 年前”文字、不切到人脸、长时间运行不漏内存、低功耗设备不跑浏览器。最后一条有实例：有人用 Pi Zero 2 W 跑浏览器相框，SD 卡约一年就坏，于是改写成不用浏览器的版本（[HA 论坛](https://community.home-assistant.io/t/browserless-picture-frame-for-immich-favourites-rust-kms-drm-on-a-pi-zero-2-w/1023918)）。

还有一个可以拿来校准的外部数字。Ente 用实测分布给 Rewind 算“年拍摄量百分位”：**一年 985 张是中位数**，4,916 张进前 10%（[PR #14465](https://github.com/ente/ente/pull/14465)）。我们团队图库每人约 130 张，大多拍于今年，只有 Ente 中位用户的七分之一左右（我按 1,000 张除以 7–8 人算的）。在它上面调出来的门槛，会偏向稀疏用户。

### 我们领先和落后的地方

| 维度 | A-NAS 现在 | 做得最好的 | 判断 |
|---|---|---|---|
| 选片打分 | 学习式 importance 头，NDCG 0.694（我们的数据） | 开源没人用学习式打分；极空间“AI 选片打分”细节没公开 | 领先开源；对 NAS 无法比较 |
| 标题 | 本地 LLM + 规则检查，87/90 真实（我们的数据） | Ente 不用 LLM；immich-memories 的模型标题是实验选项；Google Recap 用云端 Gemini | 在本地方案里领先 |
| 拍摄时间来源 | #855 来源链，未上线 | PhotoPrism 优先级、LibrePhotos 宁缺毋错 | 上线后持平或领先 |
| 回忆视频 | 剪辑中心能按音乐剪，没接回忆 | 手机：Apple 一句话成片、荣耀 AI 配乐；NAS 没人公开做 | 接上就是 NAS 里少有的（推断） |
| 环境展示 | 有墨水屏和大肥鱼，没有选图逻辑 | Aura Ink 商用；社区相框多数只会随机 | 有硬件，缺规则 |
| 控制项 | 只有隐藏人物 | Google 按人、日期、类型、通知分开控制；Apple 少一点 / 永不 | 落后 |
| 日常类型 | 那年今日刷屏、行程很少 | 极空间往年今日和今日精选已上线；Ente 8 类 | 落后 |
| 家庭共享回忆 | 无 | Immich 伙伴共享（[文档](https://docs.immich.app/features/partner-sharing/)）；Ente 2026-09 加密整库共享；Google 协作回忆 | 落后 |
| 年度回顾 | 无 | Google Recap、Ente Rewind | 落后，但团队图库正适合做 |
| 儿童成长 | 已列入计划（R7 宝宝月龄，放在家庭中心算和展示），未开始 | 极空间宝宝相册，被评测者当成购买理由 | 落后，应补上 |
| 数据底座 | 6.7% 无时间、43% 无 GPS（我们的数据） | — | 先修 |

一句话：我们领先在算法，落后在产品。算法上的领先要等 P0 和 P1 上线后才能被用户感知到。“儿童成长”是 NAS 回忆最强的卖点；我们已把它列为 R7（宝宝月龄，放在家庭中心），应当补上，只是孩子的敏感照片（裸露等）一律不进入，这和现有的 S7 拦截一致。

## 4. 新玩法：接已有模块最划算，生成式画面放最后

下表的“可行性”都是估计，基于三个已知数：i3-12100（4 核 8 线程）、约 8 GB 内存、无 GPU；开发机上 Qwen3.5-4B 写一条描述约 20 秒、一条故事约 1.3 分钟；规则部分每天约 0.3 秒。i3 上的模型耗时还没量。

| 玩法 | 谁做过 | 接哪个模块 | 在 i3 上可行吗（估计） | 主要风险 | 优先级 |
|---|---|---|---|---|---|
| 纪念日回忆（成员自建的生日、纪念日，含农历） | 绿联纪念日相册；Immich、Ente 生日回忆 | 家庭中心 | 可行，纯日期查询，秒级 | 纪念日可能变成伤心日；缺离线农历表 | P1 |
| 上周 / 上月 / 季度回顾 | Ente 时间类；Google 月度精选；Noodle 每月 1 日 | 相册 | 可行，复用 K1 和 V1 | 低 | P1 |
| 墨水屏每日一张 | Aura Ink；schmelczer/frame | 墨水屏 | 可行，选图加抖动秒级 | 公共空间看到不该看的；屏幕色数未确认 | P1 |
| 回忆短片（按音乐卡点、推拉镜头） | Apple、荣耀；immich-memories；NAS 没人公开 | 剪辑中心 | 可行，夜间预渲染；720p、30–60 秒一条约半分钟到几分钟 | 配乐授权；CPU 上 AI 作曲太慢 | P1 |
| 2026 年度回顾预览 | Google Recap、Ente Rewind | 相册 + 剪辑中心 | 可行，统计秒级；VLM 写 5–10 句约 2–4 分钟一人 | Facebook Year in Review 的教训 | P1（12 月试点） |
| 事件摘要表 | Camera Roll VQA 的两层表 | Catalog | 元数据摘要秒级；LLM 摘要只给入选事件 | 编造 | P2 |
| VNAS 问相册、一句话建回忆 | Google Ask Photos；Apple；三星（≥5 张） | VNAS | 检索秒级；VLM 复核 20 张约 7 分钟，做成异步 | 绕过屏蔽；云端模型的隐私边界 | P2 |
| 大肥鱼放映和“翻相册聊天” | 照片聊天机器人论文（没有真人实验） | 大肥鱼 | 放映零成本；模板提问不用模型 | 错误“纠正”用户；场合不对 | P2 |
| 跨成员共同回忆 | Immich 伙伴共享；Google 协作回忆 | 家庭中心 | 可行，元数据匹配 | 同意；串库 | P2 |
| 节气、节日、季节主题 | Google 节日回忆；Noodle 主题按月轮换 | 相册 + 节气表 | 可行 | 母亲节一类节日会刺痛人 | P2 |
| 行程地图 | Ente 行程布局 | 相册 | 计算可行；离线地图瓦片没解决 | 43% 无 GPS | P2 |
| 故地重游（弱化版） | Memoir、Echoes 原型 | 相册 + 大肥鱼 | 可行，依赖及时上传 | 位置精度 | P3 |
| 会动的照片（2.5D 视差） | Apple 空间场景；Google Cinematic | 剪辑中心 | Depth Anything V2 Small 2,480 万参数，CPU 耗时未知 | 虚假记忆；补洞 | P3 |
| 语音旁白 | 没有成熟的本地中文先例 | 剪辑中心、大肥鱼 | 中文本地 TTS 的速度和质量未知 | — | P3 |
| 年度相册书 / 台历 PDF | fotobuch；Memory Printer | 相册 | 可行，分钟级 | 许可证未核 | P3 |
| 儿童成长时间线、宝宝精彩合集 | 极空间；Ente Memory Lane；BackThen | 家庭中心的宝宝档案 + 人脸 + S7 拦截 | 规则为主，CPU 可行（估计） | 孩子的敏感照片必须拦住；按成员可见范围展示 | P1，并入 R7 |
| AI 改图、换脸、让照片里的人说话 | — | — | — | 错误回忆约 2 倍 | 不做 |

### P1：四个“接上就能用”的玩法和一次年度试点

**纪念日回忆。** 绿联的纪念日相册由用户自己定日期，可选农历、按年重复；评测作者称它是“本次更新最满意的一个功能点”（[什么值得买](https://post.smzdm.com/p/a5o2z26x/)）。Immich v3.3 的生日回忆要求人物有名字和生日（[v3.3.0](https://immich.app/blog/v3.3.0-release)）。我们的路线：家庭中心日历里成员自建的年度事件 → 到那天按日期找往年这一天的照片 → 用 K1 和 V1 选片。不需要人脸，规则部分秒级（估计）。

风险有两个。一是纪念日会变成伤心日，比如离婚纪念日、忌日。所以只用成员自己建的日期，不从照片里推断；第一次出现时只放在应用内，不推送（Meyer 2014 的教训，见上一份报告）。二是约束：不自动读取家庭中心里的宝宝档案，只用成员自己建的纪念日。农历需要一张离线农历表；开发机上的节气 skill 明确不覆盖农历日期，要单独做一张并对照权威表核对（推断）。

**上周、上月、季度回顾。** 这是上一份报告 P1-4 的一部分。新借的一点是 Noodle 的固定日子：每月 1 日出月度回顾，3、6、9、12 月 1 日出季度回顾。日子固定，用户就知道什么时候会看到什么，这正是 Lustig 说的“可预期”（推断）。

**墨水屏每日一张。** 商用的 Aura Ink 默认每天夜里换一张，手动切换要约 1 分钟做抖动和刷新；它说自己的抖动算法针对人像调过，因为用户主要放家人照片（[TechCrunch](https://techcrunch.com/2026/06/19/auras-impressive-e-ink-photo-frame-doesnt-even-look-digital/)）。schmelczer/frame 的规则可以几乎原样搬：四个重叠池加权抽，7 天不重复，横竖匹配，切到头就换（[repo](https://github.com/schmelczer/frame)）。

我们的路线：NAS 夜里选图、裁剪、抖动，墨水屏只收一张成品图。选图池在四个之外，再加“本周纪念日”和“节气”两池（推断）。开发机上有一个把图片转成黑、白、红的 skill，说明我们的屏可能只有三色，但**色数还没确认**。三色比六色更挑照片，人像肤色会难看，所以可能要偏向风景、剪影和高对比照片，或者人像改用纯黑白抖动（推断，要在真屏上看）。角落写“3 年前 · 某市”这类短标签，白字黑描边。

墨水屏放在客厅，谁路过都能看到，所以规则要比手机严：抽屉和“永不”里的内容不上屏；早晨只放风景和中性内容（推断，依据 Lustig）。裁剪用人脸框避免切头，但不按身份挑人。选图和抖动在 i3 上都是秒级（估计）。

**回忆短片。** 2026 年 Ente 用户在讨论区要过“自动生成高光视频”（[Discussion #12921](https://github.com/ente/ente/discussions/12921)），NAS 厂商都没公开做。immich-memories 证明纯 CPU 能做：它最低一档是 2 核、4 GiB，只靠元数据和小型 CPU 分类器（[README](https://github.com/sam-dumont/immich-memories/blob/main/README.md)），我们的 i3 在它之上。

剪辑中心已经能按音乐和描述剪，缺的只是一个输入契约：一条故事（6–20 张照片、标题、描述、人脸框）交给剪辑中心。推拉镜头以人脸框为中心，FFmpeg 的 zoompan 滤镜就能做（[kburns](https://github.com/remko/kburns)）。默认配乐可以借 Ente 的办法：对回忆 ID 取哈希、对曲库取模，同一条回忆永远配同一首，相邻两条不重复（[memory_music_selector.dart](https://github.com/ente/ente/blob/81fc8d4c9b3fd87f28a85ecf2d254aae024a4e09/mobile/apps/photos/lib/services/memories/memory_music_selector.dart)）。

渲染放在夜间队列里，和 VLM 错开跑，免得 8 GB 内存被同时占满。一条 720p、30–60 秒的短片，软件编码约半分钟到几分钟（估计，要在 i3 上量）。按 8 个成员、每人每天 3 条新故事加 1 条短片粗算，一晚约 40 分钟到 1 小时（估计）。AI 作曲（immich-memories 用 ACE-Step 或 MusicGen）在 CPU 上太慢，不放 NAS 上跑（估计）。配乐授权按现在的规则先记录，不卡选择。

**2026 年度回顾预览。** 团队图库大多是今年的照片，那年今日几乎为零，年度回顾反而是现在素材最足的类型（推断）。Ente Rewind 证明不用大模型也能做：人脸识别找重要的人，图像向量对比精心写的查询文本找“有意思或让人开心”的照片；Ente 也承认看不到真实用户图库，阈值只能靠模拟和团队自己的图库调（[Ente Rewind 2025](https://ente.com/blog/rewind-2025/)），和我们的处境一样。Google 2025 年加了“隐藏某人或某张后重新生成”（[Google Blog](https://blog.google/products/photos/google-photos-2025-recap/)）。

我们的版本：照片数、最忙的一天、每月最佳一张（K1 加 V1）、出现最多的主题，VLM 只给 5–10 张入选照片各写一句（约 2–4 分钟一人，估计），可选交给剪辑中心出一条短片。门控照 Ente：描述和向量覆盖到 90% 才出模型卡片。只在相册里放一张预览卡，不推送；用户可以“隐藏后重算”，也可以选“以后再问 / 永不”。Ente 的“年拍摄量百分位”要全体用户的分布，我们没有，不做。

### P2：先建一张事件摘要表，再让 VNAS 和大肥鱼用它

**事件摘要表。** Camera Roll VQA 把相机胶卷整理成两层：每张照片一行描述，每个事件一段摘要；MLLM 按时间顺序读，每张选“新事件、扩展摘要、不动”三种动作之一（[arXiv 2606.05275](https://arxiv.org/abs/2606.05275)，只读了部分）。这正好对上我们的 Catalog（照片描述）和 R1（事件）。

建议所有 R1 事件都存一段**元数据摘要**：时间、地点、命名人物、主题标签，不调模型，秒级。只有被选进故事或被问到的事件，才用 LLM 写一段文字摘要（推断）。照 1.3 分钟一条算，给 10 万张库的上千个事件全写，要几十个小时，不值得（估计）。这张表是 VNAS 问答、大肥鱼聊天和年度回顾共用的底座。

**VNAS 问相册、一句话建回忆。** Google 的 Ask Photos 先“定计划”，按地点、人物、日期和自然语言概念去搜，再让 Gemini 逐张判断相关性，最后写回答、挑照片；用户纠正后它会“记住细节”（[Google Blog](https://blog.google/products/photos/ask-photos-google-io-2024/)）。我们把它做成 VNAS 的工具：问题解析成人物、时间、地点三类过滤加向量检索，回答“去年春天我们干了啥”时，只读事件摘要表，不现跑 VLM。回答里每一句都带对应的照片，方便核对（推断）。

一句话建回忆在检索之后，对前 20 张候选用 VLM 复核，约 7 分钟（估计），所以做成提交后几分钟出结果的异步任务。匹配不到 6 张就拒绝生成，借三星“至少 5 张”的护栏。用户的纠正（“这是野餐，不是露营”）存进一张按成员分开的“家庭事实表”，以后写标题时，G3 的卡片可以引用它。

两条红线。一，这个工具出的每条回忆，都要过和日常回忆同一个屏蔽出口。Google 的做法是，执行不了隐藏面孔的本地回忆宁可停掉（见上一份报告）。二，如果 VNAS 背后的模型在云端，只发结构化元数据和已生成的描述，不发原图（推断）。写操作，比如隐藏某人、分享回忆，走 VNAS 的审批卡（推断）。

**大肥鱼。** 最便宜的一步是“放映”：桌宠举着小屏播放夜里渲染好的短片，没有额外推理（推断）。再往前一步是“翻相册聊天”。一篇 2026 年的论文做了照护场景的照片聊天机器人：按“地点 → 时间 → 活动”的顺序提问，“谁”只用人脸识别的结果，最后一个开放问题引出回忆；对话代理每轮在确认、温和纠正、接住跑题、换照片、改天再聊五种动作里选。但它没有真人实验，还出现过把合理答案“纠正”成错误答案的情况（[arXiv 2604.06184](https://arxiv.org/html/2604.06184)）。

我们的版本：大肥鱼每天最多主动一次，拿一张已经通过屏蔽和时段规则的照片，问一个具体问题（“这是在哪儿？”）。问题用模板，不用模型。永不纠正用户；“谁”只用已命名的人脸；用户说“不想聊”，这张照片进冷却。答案写进家庭事实表。这样它既是玩法，也是在给图库补地点别名和活动名，补的正是 G3 卡片缺的字段（推断）。

**跨成员共同回忆。** 2026 年 Immich 讨论区赞数较多的两条回忆需求（10 赞和 9 赞），都是让伙伴或共享相册的照片进回忆（[#26298](https://github.com/immich-app/immich/discussions/26298)、[#27152](https://github.com/immich-app/immich/discussions/27152)）。Immich 的伙伴共享要按伙伴单独开启，开了之后对方的照片才进你的回忆（[文档](https://docs.immich.app/features/partner-sharing/)）。我们的路线：两个成员各自图库里“同一天、相距不远”，或同一张照片里同时出现双方的命名人脸，生成一条只推给这两个人的回忆。只用双方都明确共享给对方的照片，每个成员都可以设“我的照片不进别人的回忆”。PhotoPrism 不分用户估位置、把伴侣的照片标成我的位置的教训（见上一份报告）在这里同样适用。

**节气、节日、行程地图。** 节气回忆用开发机上已有的离线节气表（推断）。节日回忆照 Google 的态度：可以出，但必须能改名、能移除，因为每个家庭的传统不同（见上一份报告）。行程地图的计算不难，难的是离线地图瓦片：不想把坐标发出去，就要自己备瓦片（推断）。

### P3 和不做的

2.5D 视差可以用 Depth Anything V2 Small：2,480 万参数，Apache-2.0；更大的版本是 CC-BY-NC，不能商用（[GitHub](https://github.com/DepthAnything/Depth-Anything-V2)）。没找到它在 x86 CPU 上的耗时。CHI 2025 的结果是“AI 改图再生成视频”让错误回忆翻倍，视差只是轻微位移，风险低一些，但补洞会凭空造出画面。所以只做小位移、不补洞、标注“AI 生成”，放在 P3。语音旁白缺中文本地 TTS 的可靠基准。相册书有现成的开源排版器 fotobuch，输出 Typst 和 PDF（[文档](https://eddyxorb.github.io/fotobuch/print.html)），许可证没核。故地重游依赖手机及时上传，NAS 拿不到实时位置。

（更正：儿童成长时间线和宝宝精彩合集不在“不做”之列。我们的约束是不使用涉及未成年人的**敏感**数据，即孩子的裸露等敏感照片一律不进入、也不拿来抽查；按家庭中心的宝宝档案做月龄和成长回忆本来就是计划中的 R7。参考：Ente 的 Memory Lane 在已知生日时排除 3 岁以前的照片（[memory_lane_service.dart](https://github.com/ente/ente/blob/81fc8d4c9b3fd87f28a85ecf2d254aae024a4e09/mobile/apps/photos/lib/services/memory_lane/memory_lane_service.dart)），做法上可以借鉴它的门槛。）

不做的是：换脸、补出没拍到的场景、让照片里的人动起来说话。研究显示受访者能接受改环境，但拒绝改变人物身份的编辑（[arXiv 2602.03104](https://arxiv.org/abs/2602.03104)，只读到摘要），而且原图永远不改。

### 哪些算“开创”

就这次检索所及，有四样还没人做成产品（推断）。第一，NAS 上自动配乐的回忆短片，七家 NAS 都没公开。第二，把家庭日历、节气和时段规则接进墨水屏的选图，商用相框没公开选图逻辑，社区相框只做到加权随机。第三，用桌宠提问来补家庭事实、再反过来改善标题，目前只有照护场景的研究原型。第四，Lustig 建议的“抽屉”和“为什么给你看这条”，没找到任何产品实现。这四样都建在已有模块上，算力也够。

## 5. 更新后的路线图

| 阶段 | 项目 | 和上一份报告的关系 | 依赖 | 怎么算做完 |
|---|---|---|---|---|
| P0-1 | 拍摄时间来源链，加时区链；截图、文档、证件、银行卡从降权改为排除 | 确认并扩展上一份 P0-1 | #855 | 回忆里来源为“上传时间”的照片为 0；时区未知的照片不进那年今日 |
| P0-2 | 位置估计限同一成员、同一设备，只在同一事件内传播；没定位的天记“位置未知” | 确认并扩展上一份 P0-2 | P0-1 | 留一法按窗口和设备分档的精度表 |
| P0-3（新） | 评测口径：切分报容差 F1、Pr_error、第二标注人；选片报 CUFED MAP@5%；标题分“愿不愿用”和“逐条核实”；Wilson 门槛合并卡 | 把上一份 P2-8 前移并扩展 | 无 | 三张基线表：切分、选片、标题 |
| P1-1 | 屏蔽控制，加抽屉、“为什么给你看”、时段规则、删除后提示；推送和应用内分开，推送默认每周 1–2 条 | 上一份 P1-5，提到 P1 第一位并扩展 | P0-1 | 所有生成路径（含墨水屏、大肥鱼、剪辑中心）出现 0 次 |
| P1-2 | 行程 v3：分母含没定位的天，先数常去再滤张数，距离分两档，移植 Ente 合成用例，冷却日志按“日期重叠 + 50 km”迁移 | 修正上一份 P1-3 | P0-1、P0-2 | 合成用例全过；5 天图库得出“家未知” |
| P1-3 | 那年今日 ≥2 个年份；按类型档次排序；上周、上月（每月 1 日）、季度回顾；主题按月轮换 | 扩展上一份 P1-4 | P0-1 | 模拟一年里各类型占比和空白天数 |
| P1-4（新） | 纪念日回忆（家庭中心）；墨水屏每日一张 | 新增 | P1-1 | 主人判“推得对吗”；在真屏上看抖动效果 |
| P1-5（新） | 回忆短片接剪辑中心，夜间预渲染；12 月做 2026 年度回顾预览 | 新增 | P1-1 | i3 上量一晚的总耗时；预览只放卡片、不推送 |
| P2-1 | 选片：事件类型零样本、清晰度事件内 z 分数、软时间桶、近重复只放宽“相似”、人脸尺寸下限 | 修正上一份 P2-6 | P0-3 | CUFED MAP@5%；主人 Top-k 命中率 |
| P2-2 | 调度和缓存，加视频预渲染队列 | 上一份 P2-7 | — | 同一天重跑无重复；内存峰值不超限 |
| P2-3 | 反馈：记显示日志；Thompson 采样按类型和理由做臂，先影子运行 | 修正上一份“反馈学习”一段 | P1-1 | 影子日志和真实选择的差异报告 |
| P2-4（新） | 事件摘要表 → VNAS 问相册和一句话建回忆 → 大肥鱼放映和聊天；跨成员共同回忆；节气节日；行程地图 | 新增 | P1-1、P2-2 | 屏蔽在 VNAS 工具里同样生效；家庭事实表可查可删 |
| P3 | 2.5D 视差、语音旁白、相册书、故地重游 | 新增 | 先实测耗时 | — |

这样排有两个理由。第一，P0 的三条决定了后面所有评测能不能信。时间和位置不修，团队图库上量到的多半是数据缺口；尺子不换，0.34 对 0.34 这种结果还会再出现。第二，P1 把控制放在所有新展示面之前。墨水屏挂在客厅，大肥鱼在桌面上主动开口，短片可能被转发，它们都是“推”到人面前的，Pinter 和 Lustig 记录的伤害正发生在这类场景里。控制先就位，新玩法才能放心开。

P1 里的四个新玩法都只是“接线”：纪念日读家庭中心，月度回顾复用 K1 和 V1，墨水屏复用现有的转图 skill，短片复用剪辑中心。真正的新代码集中在 P0 和 P1-1、P1-2。

## 6. 还没查清和要我们自己测的地方

**资料里没有的。** 6 小时断档没有论文直接测过，Graham 的 6–24 小时只是二手转述。读到的论文都没有量化“切分时加 GPS 能提高多少 F1”。在个人手机图库上评测行程识别精确率和召回率的论文没有找到；Ente 自己也没有人工标注的准确率。没有研究在个人相册上人工统计过 LLM 回忆文案的幻觉率，也没有中文个人相册的叙事数据集。没有研究直接比较“每天、每周、每月推送”的用户偏好；怀旧研究的对象几乎都是英美用户。

竞品这边：绿联 2026 年的“回忆管家”只见搜索摘要；极空间有没有自动回忆视频、会不会推送通知、能不能隐藏某人，都没找到官方说明；QuONE 的那年今日怎么挑图没披露；荣耀和华为是不是同一套算法无法确认；群晖 2026 年的更新日志抓不到，不能完全排除新加了回忆。Ente v3 那两个评审意见，截至提交 `81fc8d4` 还没修，以后可能会修；Rewind 什么时候对外开放没有日期。immich-memories 是否按节拍卡点，没能确认。

硬件和设备：Depth Anything V2 Small 在 x86 CPU 上的耗时、FFmpeg zoompan 在 i3 上的渲染耗时、中文本地 TTS 的速度和质量，都没有可靠数据；Qwen3.5-4B 的 20 秒一张只是开发机上的数。我们墨水屏的色数没确认，“可能是三色”只是从转图 skill 推出来的。离线农历表现在没有。fotobuch 的许可证没核。

**要我们自己测的。** 有十件事。第一，在验证库上请第二个人标注切分边界，算出人和人的一致率，再用容差 F1 和 Pr_error 重比 6 小时、1 小时和内容细分三种方案。第二，把 Ente 约 40 条行程测试移植成合成用例，并在团队图库上比较“分母含 / 不含没定位的天”。第三，请主人标注团队图库和开发机图库里的真实出行，用 ROC 定 10 km 和 50 km 两档阈值。第四，在 CUFED 测试集上算我们头的 MAP@5% 和 MAP@10%，按 CUFED 口径算人类基线，再试事件类型零样本分类能补回多少。第五，时间桶软约束对硬约束，用主人的 Top-k 命中率比较。第六，现有 90 条标题按“每个实词有出处”重跑，数多拦的错和误拦的好。第七，统计团队图库的时区字段覆盖率，并用跨设备近重复量一次钟差。第八，在 i3 上量一晚的总耗时：规则、描述、标题、短片渲染、墨水屏出图，看内存峰值。第九，在真实的墨水屏上比较人像和风景的抖动效果，确认色数。第十，推送上线后，按周记打开率和关掉推送的人数，决定默认频率是否要调；反馈攒够之后，再决定 L1–L3 什么时候从影子运行转正。

## 结论

这次精读改变的，主要是“该相信哪些数字”。多数参数的方向已经有文献撑着，反而是两个看起来最有信息量的数——切分 F1 0.34 和 Spearman 0.41——现在都解释不了：前者被标注噪声淹没，后者和文献口径不同。再加上团队图库每人只有约 130 张，只有真实中位用户一年拍摄量的七分之一，在上面调出来的门槛会偏向稀疏用户。所以下一步的瓶颈是评测和数据，不是模型。先换尺子、补底座，比再调一轮权重更值。

市场上的空档也不在算法，而在“展示面”。NAS 厂商还停在往年今日和幻灯片，手机已经到一句话成片和大模型年度回顾；A-NAS 手里恰好有剪辑中心、墨水屏、大肥鱼和 VNAS，把回忆接上去，就能做出 NAS 里还没人做的东西。但每多一个展示面，就多一条把不该看的内容推到人面前的路。怀旧研究给的答案很一致：给控制、给解释、给可预期的时间，而不是更聪明地猜用户的情绪。这也说明反馈学习该学的是“用户想看哪类回忆、因为什么理由”，而不是“哪张照片被点得多”。

## 关联

- [回忆方案（draft）](../specs/photo-memories.md)
- [离线实验报告](photo-memories-offline-experiment.md)
- [开源借鉴调研](photo-memories-prior-art.md)
- [团队图库主人评审分析](photo-memories-owner-review-2026-12.md)

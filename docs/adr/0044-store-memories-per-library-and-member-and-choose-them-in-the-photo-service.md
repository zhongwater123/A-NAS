# 0044：回忆的信号按内容对象存，故事按图库存，展示和行为按成员存，都由相册服务选

状态：proposed（2026-12-22 起草；D2、D3 由用户 2026-11-12 定下，见[离线实验中定下的产品决定](../decisions/2026-11-12-photo-memories-offline-decisions.md)和[离线实验报告的“40 个点”](../research/photo-memories-offline-experiment.md#40-个点)；行为见[相册回忆规格](../specs/photo-memories.md)，做法见[实施方案](../architecture/photo-memories.md)）

相册回忆每天从成员看得到的照片里挑 0–3 个故事。要存三类东西：每张照片的回忆信号、每天选出的故事、每位成员看了什么做了什么。还要定由谁来选。这些落成 Catalog 的表（迁移 27–33）之后，改存法要迁移数据；成员的展示和行为记录丢了也补不回来。

## 决定

1. **信号按内容对象存，放一张通用的信号表。** `photo_signals(object_id, derivation, model, values, created_at)`，主键是内容对象和派生名（`memories-signals/v1`）。副本和重复照片共用一份，和 `embeddings` 一样。`values` 是 JSON，缺的项写 null，不写 0。模型换了的行重新算。照片永久删除时随对象一起删；关闭某个图库的回忆时不删，别的图库还要用。
2. **故事按图库存，共享图库全家一份。** `stories(library_id, day, story_key, …)` 和 `memory_runs` 是派生数据：删掉只丢历史，下一次检查就重算，不进必备备份。冷却和跨天去重读前 400 天的记录。
3. **展示和行为按成员存，用故事键引用故事。** `story_views`、`story_actions`、`story_preferences` 都带 `account_id`，只有本人读得到，不进活动记录。故事键只用重算后不变的参数拼成（例如“那年今日 + 年 + 月日”“出游 + 出发日”），故事删掉重算以后，成员的记录照样接得上。展示和行为保留 400 天；隐藏、少推、去掉某张是成员的决定，不过期，关闭回忆时也保留。
4. **选故事全在相册服务（Go）里做。** 规则是 [`internal/photos/memories`](../../internal/photos/memories) 里的纯函数，读库和写结果在相册服务。AI Worker 只算要用模型的信号、照片描述和标题，不知道照片属于谁。每个图库每天凌晨 4 点后算一遍，有新照片不重算；这一遍不用模型，开始前问一次门控，不等空闲。

## 后果

- 故事键的格式成了接口：改了格式，旧的展示、行为和决定就接不上新故事。要改就写迁移，把旧键换成新键。
- 共享图库的故事全家一样，每个人不同的只有展示、行为和决定。学习也只能按图库学（共享图库合并全家的行为），不能按人定制选哪些故事。
- 回忆的隐私过滤都在相册服务里：截图证件和敏感画面在每天那一遍排除，隐藏人物、回收站、去掉的照片和跨图库在每天那一遍和读接口里都挡；有一年的 Go 测试逐天核对（[`memorygate_test.go`](../../internal/photos/memorygate_test.go)）。
- 相册服务每天多一次全库读取。开发机上合成图库 10 万张一遍 39 秒 CPU、峰值 634 MiB，门槛是 5 分钟；实验 NAS 上的实测等合入后再做（[离线实验报告的“阶段 7”](../research/photo-memories-offline-experiment.md)）。
- 信号表是通用的，以后别的功能要存每张照片的分数，可以换一个派生名放进来，不用再加表。

## 未选择

- **信号按资产存：** 同一张照片的副本和重复照片要各算一遍。信号只取决于原图的字节，按内容对象存就够了。
- **故事按成员各存一份：** 故事是照片的内容，和人物库一样按图库算；喜不喜欢是各人自己的事，放在展示和行为里。
- **行为记录引用故事的行 ID：** 故事每天删掉重算，行 ID 跟着变，成员的记录就丢了。
- **在 AI Worker 里选故事：** Worker 不知道照片属于谁，也不该知道（[ADR 0016](0016-ship-photo-ai-as-a-built-in-offline-capability.md)）；隐私过滤要看图库、成员和隐藏人物，只有相册服务有这些信息。
- **有新照片就增量更新故事，或者每晚无条件全部重算：** 纯增量很难保证结果正确；每晚无条件重算又白占 CPU。故事都按拍摄日期锚定，当天新拍的照片要到周年才会进回忆，每天算一遍就够了。

## 关联

- 规格：[相册回忆](../specs/photo-memories.md)
- 架构：[相册回忆实施方案](../architecture/photo-memories.md)
- ADR：[ADR 0016](0016-ship-photo-ai-as-a-built-in-offline-capability.md)、[ADR 0028](0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md)（向量不常驻内存）、[ADR 0043](0043-let-the-eink-screens-read-public-memories-through-the-family-service.md)
- 决定：[离线实验中定下的产品决定](../decisions/2026-11-12-photo-memories-offline-decisions.md)、[接进相册服务时定下的决定](../decisions/2026-12-11-photo-memories-implementation-decisions.md)
- 代码：[表结构（迁移 27–33）](../../internal/photos/catalog.go)、[选故事的规则](../../internal/photos/memories)、[每天那一遍](../../internal/photos/memorystories.go)、[信号](../../internal/photos/memorysignals.go)、[展示和行为](../../internal/photos/memoryread.go)

# Venus 的剪辑风格先只开放“智能推荐”

状态：decided（2026-12-30，用户）
更新时间：2026-12-30

## 问题

准备页的“剪辑风格”有智能推荐、人物优先、风景优先、时间顺序四个选项。后三个会改变交给规划模型的话，但改成[按画面选片](2026-12-25-venus-pick-by-pictures.md)以后，没有在真实素材上比过它们有没有效果。成员选了却看不出差别，会以为功能坏了。

## 选项

- **照旧开放**：不用改，但效果没有依据。
- **去掉三个按钮**：页面干净，成员看不到以后还会有，放开时要把按钮加回来。
- **三个按钮留在原位，置灰标“未开放”**：成员知道有这几种，现在选不了。

## 决定

用户 2026-12-30 提出：“还有一个剪辑风格的，我根本没有尝试这些指令有没有效，要不先改成未开放？”，看过几种做法后选了第三种：“置灰未开放”“只留智能推荐，其余三个置灰标未开放”。

落实时的做法：

1. **以前选了这三种的作品**：准备页显示成智能推荐；从现在起开始生成、失败后重试或重新生成，都按智能推荐，不把旧风格的话交给模型。不改作品里已存的风格。
2. **已经做好的成片、改动前就在生成的任务不变**：它们按任务开始时的设置走完，不重新规划。
3. **放开的条件**：先在真实素材上和智能推荐对比过，看得出差别。哪些开放只写在服务端的风格目录里，放开时改那一处，再补上这次对比的结果。

这推翻了 [2026-12-03 的决定](2026-12-03-venus-style-shot-order.md)和 [2026-12-11 的决定](2026-12-11-venus-acceptance-feedback.md)中“四个风格都能选”的部分；三种风格各自写什么话、怎么排先后不变，放开后照用。

## 关联

- 规格：[Venus 开始页与准备页](../specs/venus-start-prepare.md#规则)的“剪辑风格”
- 技术设计：[开始页与准备页](../architecture/venus-start-prepare.md)的“剪辑风格”、[生成与编排](../architecture/venus-generate.md)
- 代码：[`domain.VenusStyles`、`domain.VenusOpenStyle`](../../internal/videocut/domain/venuscatalog.go)、[`domain.VenusPlanning`](../../internal/videocut/domain/venusstyle.go)；准备页 [`Settings.tsx`](../../web/src/videocut/screens/prepare/Settings.tsx) 的 `StylePicker`
- 测试：[`venusstyle_test.go`](../../internal/videocut/app/venusstyle_test.go)、[`Settings.test.tsx`](../../web/src/videocut/screens/prepare/Settings.test.tsx)

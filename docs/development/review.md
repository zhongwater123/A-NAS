# 评审

本页写怎样评审一个 PR、怎样处理意见。每个 PR 都要做到的几条在 [CONTRIBUTING.md](../../CONTRIBUTING.md#评审)，什么问题值得开 PR 在[什么问题值得修](../../CONTRIBUTING.md#什么问题值得修)。

- **评审没有意见、检查全绿，还不等于可以合并。** 评审结论写明读了什么、跑了什么、没查什么；描述、规格和工具回答里说的行为，要能指到产生它的代码。改存储、更新、权限或写文件的做法时，另外回答四个问题，并在交付前由没参与编写的人或新开的 AI 会话再评一次。做法指怎样落盘、改写已有数据、升级、判断权限；照已有的写法加一列、多存一个字段不算，拿不准就再评一次。
  - 服务端已经做了，回应却丢了，再试一次会怎样？
  - 保存失败时，页面怎样说，用户填的内容还在不在？
  - 读取失败会不会被当成“没有”？
  - 用户确认时，状态已经变了会怎样？
- 评审前先读改动路径上的各级 AGENTS.md，评审工具也一样。
- **Codex 评审：** 每次推送后在 PR 里留言 `@codex review`，等它评完当前的头提交，再逐条处理；一天内没有回应，在 PR 里写明，改请没参与编写的人或新开的 AI 会话评。交付前列出还没标为解决的讨论，逐条回复：

  ```bash
  gh api graphql -F n=<PR 编号> -f query='query($n:Int!){repository(owner:"zhongwater123",name:"A-NAS"){pullRequest(number:$n){reviewThreads(first:100){nodes{isResolved comments(first:1){nodes{url}}}}}}}' \
    --jq '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved | not) | .comments.nodes[0].url'
  ```

- 处理完意见后在原讨论串写明改了什么、对应提交和验证；不改或暂缓则说明理由和去向。讨论标为解决不替代这条回复。
- 交付前核对远端 `main` 和 PR 当前的头提交，记录该提交的必需检查结果。更新分支或推送后重新核对，不沿用旧提交的绿色结果。检查未结束可以请人评审，但应注明仍在验证，并跟进到结果出来。
- 按字节数与近期修改次数（`git log --since`）衡量文件，不只看行数：超长的行让行数失真，改得最频繁的文件也是并行分支最常冲突的地方。涉及拆分时，对照[重构清单](refactoring.md)核实纯移动、行为修复和验证结果。
- 提新 issue 前先查开放的评审索引 issue（[#159](https://github.com/zhongwater123/A-NAS/issues/159)、[#267](https://github.com/zhongwater123/A-NAS/issues/267)、[#319](https://github.com/zhongwater123/A-NAS/issues/319)、[#357](https://github.com/zhongwater123/A-NAS/issues/357)）及其子 issue。范围内已有的 issue 用新证据重新定级，不因为已有 issue 就略过；结构上的热点即使已有 issue，也在评审总结里点出。
- 子代理或工具报出的高严重度问题，先自己复现核实再行动。
- **偶发失败先登记再重跑：** 当天在 issue 或调查里记下运行链接、测试名与报错，不能只重跑了事。先当成产品的问题查，再看是不是两个 PR 合在一起的真冲突，最后才怀疑测试（[并行](testing.md#并行)）。修偶发失败的 PR 优先合入。
- 评审或试用时发现、这次不修的问题，合并前记下来：满足[开 PR 的条件](../../CONTRIBUTING.md#什么问题值得修)的写成 issue，其余在这次审查的索引 issue 里记一行。
- 安全问题按 [CONTRIBUTING.md 的“评审”](../../CONTRIBUTING.md#评审)私下交给维护者。

## 关联

- [大改动](large-changes.md)
- [测试与验证](testing.md)

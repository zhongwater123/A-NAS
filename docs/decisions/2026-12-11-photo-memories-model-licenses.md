# 回忆用到的模型与权重能否进产品

状态：pending
更新时间：2026-12-22

## 问题

回忆要新增四个模型：

- 重要性小头的线性权重：由 CUFED 镜像训练，CUFED 的标注是 CC BY-NC 2.0。
- 敏感画面（S7）的 Marqo 和 Falconsai 两个分类器。
- 闭眼（S4）用的 MediaPipe 人脸关键点模型。

[模型许可规则](2026-10-10-model-license-rule.md)要求进入产品的模型代码与权重都允许商用。实验阶段许可只记录，不作为淘汰理由（[2026-11-12 的决定](2026-11-12-photo-memories-offline-decisions.md)），所以这四个模型的许可都只记录过，还没有逐项确认。

## 选项

- **逐项确认许可**：允许商用的直接进产品。
- **重要性小头换数据重训**：换用允许商用的数据重训权重，代价是要重新标注或找数据，并重做选片的对比。
- **换掉或不用**：许可不行、又没有替代的模型，就去掉对应的信号，规格和排序跟着改。

## 决定

待定。

## 关联

- 规格：[相册回忆](../specs/photo-memories.md)
- 研究：[相册照片重要性小头](../research/photo-importance-head.md)、[相册回忆的选型与离线实验](../research/photo-memories-offline-experiment.md)

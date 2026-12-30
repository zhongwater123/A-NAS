# 宝宝月龄回忆做不做、在哪里算

状态：pending
更新时间：2026-12-22

## 问题

回忆的 40 个选型点里，只有宝宝月龄（R7）还没定：要不要按宝宝的月龄推回忆，要的话在哪里算、在哪里展示。宝宝的照片和出生日都由家庭中心管（[ADR 0029](../adr/0029-keep-the-baby-as-a-profile-and-channel-photos-in-the-shared-library.md)），相册服务不知道哪些照片属于哪个宝宝。没定之前，[回忆规格](../specs/photo-memories.md)第一版不做这一类。

## 选项

- **第一版不做**：五类故事里没有宝宝月龄，规格把它列在“非目标”里。
- **家庭中心算日子、相册服务选片**：家庭中心按出生日算出哪天该推，在宝宝频道展示；选片交给相册服务新增的选片接口，照片仍按相册的权限和过滤规则来。这是离线实验报告的建议。

无论选哪个，[未成年人的硬约束](2026-11-12-photo-memories-offline-decisions.md)都不放宽：孩子的裸露等敏感照片一律不进入回忆。

## 决定

待定。

## 关联

- 规格：[相册回忆](../specs/photo-memories.md)、[家庭中心：宝宝频道](../specs/family-center.md)
- 研究：[离线实验报告的 R7](../research/photo-memories-offline-experiment.md#40-个点)

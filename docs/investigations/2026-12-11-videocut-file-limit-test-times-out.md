# 添加素材上限测试在等作品卡片时超时

状态：resolved；问题在测试的搭建和浏览器内的快照发布，实测见下文，实验 NAS 上没有可补充的验收
更新时间：2026-12-11

## 现场

`PreparePage.test.tsx` 的 “adds files up to 200 (添加素材)” 在 CI 上耗时 2.7–8 秒，开发机 WSL 中单独运行约 1.1 秒。#1088 的 Project checks 连续两次失败，其中一次耗时 5556 ms：`prepare()` 等开始页的作品卡片（“11-02至11-03·2天”）超过 `findBy…` 的 5 秒上限，用例还没打开准备页，也没点「添加素材」。[CI 作业](https://github.com/zhongwater123/A-NAS/actions/runs/48763138463/job/149915245177)

## 慢在哪里

用例要的只是“作品已有 198 段”，`prepare()` 却经开始页的本机导入造出这 198 段：

- 每段读取后发布一次快照；建项后每段的首帧又排进缩略图 PUT 队列（并发 4），每次传完或失败再发布一次快照。开始页仍挂着 198 行导入清单，每次快照都让它重绘。缩略图的传输结果不改变页面上的任何内容（页面已有本地首帧）。[本机导入](../../web/src/videocut/model/localImport.ts) · [导入面板](../../web/src/videocut/screens/start/ImportPanel.tsx)
- 用例把查询间隔设成 30 毫秒，同时还在轮询作品列表。

单核（`taskset -c 0`，近似 CI 负载高时）运行时间翻倍；CI 的并行负载更重，就越过了 5 秒。

## 修复

- 缩略图传输结果只更新本机导入内部的状态（`noteTransfer`），用于定时报到与离页提示，不再发布快照。[本机导入](../../web/src/videocut/model/localImport.ts) · [快照不变的回归断言](../../web/src/videocut/model/localImport.test.ts)
- 上限用例从 `VenusFake` 中已有 198 段的作品开始，经「添加素材」选三段，断言服务端存了前两段、共 200 段，第三段不显示并有提示；轮询用页面默认间隔。“上限 200 段”的验证不变。[上限用例](../../web/src/videocut/screens/prepare/PreparePage.test.tsx)
- 没有放宽等待上限。

## 实测

WSL ext4 副本中单独运行该用例，各三次：

| 用例 | 产品代码 | 多核 | 单核 |
| --- | --- | --- | --- |
| 原用例 | 原代码 | 1079–1159 ms | 1882–2128 ms |
| 原用例 | 不再发布快照 | 817–838 ms | 1239–1534 ms |
| 新用例 | 不再发布快照 | 332–372 ms | 584–667 ms |

## 关联

- [本机导入与缩略图设计](../architecture/venus-start-prepare.md)
- [WSL 检查技能](../../.agents/skills/check-in-wsl/SKILL.md)

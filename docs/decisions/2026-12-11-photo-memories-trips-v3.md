# 出游识别换不换新版

状态：pending
更新时间：2026-12-22

## 问题

出游（R5）现行的规则按“有照片的天数”认常驻城市，离开 10 km 以上、至少 20 张、跨 2 天算一次出游。Ente 在 2026-11 换了一版新规则，理由是旧规则漏掉周末、轻装、自驾和搬家前后的出游，还会把在家的日子当成出游（[ente-io/ente#14444](https://github.com/ente-io/ente/pull/14444)）。离线实验照它的思路写了新版（常住地要反复回来、常去的地方不算出游、首尾修剪），和现行规则并排跑，还没决定换不换。

## 选项

- **保留现行规则**：[回忆规格](../specs/photo-memories.md)里五类故事表的写法，代码在 [`memories_trips.py`](../../ai/eval/memories_trips.py)。
- **换成新版**：[`memories_trips_v3.py`](../../ai/eval/memories_trips_v3.py)，比 Ente 多修了两处它评审里没解决的问题。

## 决定

待定：要等不标版本的对比评审，评审人看不出哪条出游来自哪一版，再看哪一版对的多。

## 关联

- 规格：[相册回忆](../specs/photo-memories.md)
- 研究：[相册回忆的选型与离线实验](../research/photo-memories-offline-experiment.md)、[开源借鉴](../research/photo-memories-prior-art.md)

# 相册美学评分

状态：draft（决定已于 2026-12-04 定下，用户说“开始做”后实现；Worker 一侧已由 [#504](https://github.com/zhongwater123/A-NAS/pull/504) 实现）
更新时间：2026-12-04

## 目标

相册在设备空闲时给照片打两个分：美学分（好不好看）和技术分（清晰、曝光、噪点等拍得好不好），都是 1–5 分。分数用来挑精选与封面，之后再做清理建议和连拍挑一张（[#480](https://github.com/zhongwater123/A-NAS/issues/480)）。

打分模型已经能在 AI Worker 里运行（`score_aesthetic`，[美学打分](../architecture/photo-ai.md#美学打分)），但相册服务从不调用它（实验 NAS 上装了什么见[当前状态](../status/CURRENT.md)）。本规格补上相册这一侧：什么时候排队、分数存在哪里、接口和界面怎样用，以及怎样和其他本地 AI 分着加载。

本规格与[照片打分](photo-scoring.md)不是一回事：照片打分是人工给照片打分、为训练收集数据的可移除模块；美学评分是相册用训练好的模型自动给照片打分。

## 非目标

- 不在设备上训练或微调模型；换模型随 release 交付。
- 第一版不给视频打分；动态照片按静态主图打分。
- 不自动删除、隐藏或移动照片。清理建议只列出、由人确认，且不在第一版。
- 第一版不做连拍分组：要先能认出连拍，另立规格。
- 权重不随默认发布分发：训练数据的权利待法务确认（[部署清单](../../deploy/models/qwen35-4b-aesthetic-scorer.json)）。没装模型包的设备上，本功能不排队，界面也不出现。
- 打分器不自己解码原图：HEIC、RAW 与超大照片由相册的 AI 输入管线统一解码、转正与缩放。

## 场景

### 导入后在空闲时打分

- Given：设备装了打分模型包，图库开着美学评分。
- When：成员导入照片，设备进入空闲。
- Then：照片排进美学评分任务，在向量、检测、人脸与宠物、读文字的任务之后执行；打完后照片有美学分与技术分，记录模型 ID。同一内容对象的副本与重复照片共用一份分数。

### 没装模型包

- Given：Worker 的 `info` 不报告 `aestheticModel`。
- When：照片导入或相册服务启动。
- Then：不排美学评分任务，接口不返回分数，界面没有任何美学评分的入口与进度，也不提示“未安装”。装上模型包、Worker 重启后，相册服务把还没有分数的照片全部排队。

### 有人使用设备

- Given：正在给一张照片打分。
- When：有人打开相册，或处理器、内存、磁盘压力升高，门控关闭。
- Then：Worker 挂断打分（视觉塔每一块之前检查一次），这张照片退回队列、不计尝试次数，AI 卡片显示暂停原因。是否释放打分模型按暂停原因，与读文字相同。

### 换了打分模型

- Given：照片已有旧模型的分数。
- When：新 release 带来新的打分模型，Worker 报告的 `aestheticModel` 变了。
- Then：已有分数的照片全部重新排队。新分数出来之前，旧分数照常参与精选与排序；按分数设的阈值要在新模型上重新核对。

### 浏览精选

- Given：图库里有已打分的照片（第一版界面是 AI 聚合里的“精选”，见“已确认的决定”第 2 条）。
- When：成员打开精选。
- Then：按美学分从高到低列出这个成员能看到的照片。还没打分的照片不出现；正在打分时注明“还在整理，已评 N / 总数”。

### 照片无法打分

- Given：原图无法解码、AI 输入渲染不出来，或模型返回的分数不是有限数。
- When：打分。
- Then：任务失败，记录稳定的错误类别（`undecodable`、`invalid_result`），不再自动重试，直到换了模型。AI 卡片计入“无法识别”的张数。

### 关闭图库的美学评分

- Given：图库开着美学评分（每个图库一个开关，默认开，见“已确认的决定”第 4 条）。
- When：私有图库的主人或共享图库的管理员关闭它。
- Then：不再为这个图库排任务；这个图库独有的分数删除，同一张照片在另一个开着的图库里照常保留。重新开启时补排。

## 技术边界

- **输入**：相册的 AI 输入管线统一处理图片大小，打分不用 `thumbnail/v1`。打分与检测、读文字用同一份放大输入（[`aiinput.go`](../../internal/photos/aiinput.go)：每个任务从原图渲染，长边 1600 px，已按 EXIF 转正，只在内存里交给 Worker，不落盘）；同一张照片同时有到期的检测类任务时共用一次渲染。打分器的图像处理器再把它缩到约 100 万像素以内，与训练、EVA 测试的条件一致。代价是速度：开发机 CPU 上约 100 万像素的图每张约 31–40 秒，实验 NAS 上只测过 640 × 480（模型已加载时约 3.0 秒），100 万像素待实测（PR 3）。
- **任务**：复用持久任务表，新增派生 `aesthetic/v1`。每次打分在 `scans(object_id, derivation, model)` 留一行，模型变了重新排队，与检测、读文字相同。
- **存储**：派生数据以内容对象为键，放在目录库新的一步迁移里，带 `Down` 并在 `migrate_test.go` 加撤销测试：

  ```text
  aesthetic_scores(object_id, model, aesthetic, technical, created_at)
  ```

  分数不截断，偶尔略超出 1–5。照片彻底删除时一并删除。分数是派生数据，可以清除重建，不是用户数据。
- **资源**：单独的阶段。打分器常驻约 1.7 GB；640 × 480 的图峰值约 1.9 GB（实验 NAS 实测，Worker cgroup），约 100 万像素的图在开发机上峰值约 2.3 GB，清单的 2 GiB 要在 PR 3 按实测调整，不与检测类模型或读文字的模型同时加载。门控按 Worker 报告的 `aestheticMemoryBytes`（清单先按 2 GiB）判断，沿用“加载后仍留出余量”的规则。线程数与其他模型相同。
- **权限**：分数只随照片资产一起返回，走同一套 Policy（`assetRules`）。新的读取路径补进 `leak_test.go`：看不到的照片，分数也查不到。
- **进度**：AI 状态多一项 `scores`：已评、排队与失败的张数，与 `texts` 相同。

## 接缝与负责人

| 接缝 | 两边 | 格式定义 | 负责 |
| --- | --- | --- | --- |
| 相册服务 → AI Worker：`score_aesthetic` 与 `info` 的 `aestheticModel`、`aestheticMemoryBytes` | [`internal/aiworker`](../../internal/aiworker/client.go)（新增客户端方法）↔ [`ai/anas_ai/worker.py`](../../ai/anas_ai/worker.py)（#504 已实现） | [`ai/anas_ai/protocol.py`](../../ai/anas_ai/protocol.py)；请求与回答的样例新放一份，Go 与 Python 两边的测试都读它（[跨进程契约](../development/testing.md#跨进程契约)） | 第 1 个 PR |
| 浏览器 → 相册服务：照片的分数、精选、AI 状态的 `scores` | `web/src/photos` ↔ `internal/photosapi` | `api/` 的 OpenAPI，`make api` 生成两边的类型 | 第 1 个 PR 定接口，第 2 个 PR 用 |

## 边界与失败

- **在等什么要看得见**：AI 卡片按阶段显示“正在评分 已评 / 总数”、暂停原因与无法识别的张数；管理员不用 root 就能看到停在哪一步、为什么。没装模型包时不显示这一阶段。
- **模型包与 Worker 不一致**：Worker 启动时核对清单哈希，不符时 `info` 不报告 `aestheticModel`，相册按“没装模型包”处理，已有分数保留。
- **内存不够**：门控以 `memory_for_models` 等原因暂停，与其他阶段相同；不会为了打分卸载正在用的检测或读文字模型。
- **数据卷只读或空间不足**：停止领取新任务，与现有 AI 相同。
- **回退**：退回没有这一步迁移的版本前，按迁移的 `Down` 删除 `aesthetic_scores`、`aesthetic/v1` 的任务与扫描记录；分数可以重建，不丢用户数据。

## 已确认的决定（2026-12-04）

1. **输入尺寸**：不用 `thumbnail/v1`，图片大小在相册的 AI 输入管线统一处理（见“技术边界”的输入）。
2. **第一版界面**：AI 聚合里加“精选”一组，按美学分取前若干张。
3. **不给成员显示分数**：只用排名；人工复检时由管理员导出 CSV。
4. **图库开关**：每个图库一个“美学评分”开关，默认开，做法与“照片中的文字”相同。
5. **阶段顺序**：放在读文字之后，作为最后一个阶段。
6. **分发**：维持现状，模型包只供内部验收单独安装，等法务确认后再进默认发布。

## 实施拆分

按[跨组件的功能](../../CONTRIBUTING.md#跨组件的功能)先通一条最简链路，再往上加；部署到实验 NAS 另行确认。

| PR | 内容 | 完成标准 |
| --- | --- | --- |
| 1：后端链路 | Worker 客户端与共享样例、迁移、`aesthetic/v1` 任务与阶段、换模型重排、AI 状态的 `scores`、照片接口的分数与 OpenAPI | Fake Worker 下“导入 → AI 输入 → 打分 → 接口返回分数”有一个自动测试走通；泄漏与迁移撤销测试通过；`make check` 通过 |
| 2：界面（叠在 1 上，先为草稿） | 按已确认的第 2–4 条做精选、AI 卡片的评分进度、开关与管理员导出 | 前端测试通过；本地栈浏览器核对 |
| 3：实机 | 在实验 NAS 上全量打分，记录约 100 万像素输入的每张耗时与 Worker cgroup 内存峰值，按实测调整 `memoryBytes`；抽样人工复检 | 验收记录；`CURRENT.md` 更新 |

## 验收证据

- `go test ./internal/aiworker ./internal/photos ./internal/photoservice ./internal/photosapi`；`cd ai && python3 -m unittest tests.test_worker`。两边都读同一份 `score_aesthetic` 样例。
- 走通整条链路的测试：Fake Worker 下上传一张照片，接口最终返回它的两个分数；换模型后重新排队。
- `leak_test.go`：看不到的照片，分数接口与精选里都没有它。
- `migrate_test.go`：新迁移可以撤销。
- 实机：实验 NAS 上全部照片的打分耗时、Worker cgroup 内存峰值，以及抽样人工复检的结果（2026-12-04 已在开发机上用同一份权重给 200 张原图打分，供复检对照）。

## 关联

- Issue：[#480](https://github.com/zhongwater123/A-NAS/issues/480)（模型交付与接入路线）；Worker 一侧：[#504](https://github.com/zhongwater123/A-NAS/pull/504)
- 架构：[美学打分](../architecture/photo-ai.md#美学打分)、[照片中的文字的资源策略](../architecture/photo-ocr.md#资源策略)、[相册技术设计](../architecture/photo-library.md)
- 规格：[相册与本地智能检索](photo-library.md)、[Web 相册界面](photo-gallery-ui.md)、[照片打分](photo-scoring.md)（人工标注，不同功能）
- ADR：[ADR 0016](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)
- 代码：[`internal/photos/airunner.go`](../../internal/photos/airunner.go)、[`internal/aiworker/client.go`](../../internal/aiworker/client.go)、[`ai/anas_ai/worker.py`](../../ai/anas_ai/worker.py)
- 部署：[打分模型清单](../../deploy/models/qwen35-4b-aesthetic-scorer.json)

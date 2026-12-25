# 技术研究

研究文档保存尚需通过原型或实机基准验证的外部技术事实、候选比较和证据链接。可逆的依赖选择保留在研究或相关技术设计中；只有难以逆转且存在真实权衡的决定才创建 ADR。

## 索引

- [本地照片 AI 模型与 Runtime 选型](photo-ai-model-runtime-selection.md)
- [相册 AI 标签校准与中文检索评估](photo-ai-label-calibration.md)（完成；2026-10-10 起按 AI 聚合从严重新校准，2026-10-12 加入 COCO train 子集）
- [相册物体检测与混合检索可行性](photo-ai-object-detection.md)（完成；D-FINE Objects365，[实施方案](../architecture/photo-objects.md)已确认）
- [应用目录扩充评审（2026-10）](app-catalog-review-2026-10.md)（完成；入选应用待实机安装验证）
- [Hermes Agent 作为 AI 助手运行时的可行性](hermes-agent-runtime.md)（按主题整理的当前结论，2026-10-14 至 10-21 的按日记录见其中的“历史”；实验 NAS 实测待做）
- [备份中心 C 端功能评审（2026-10）](backup-center-review-2026-10.md)（完成；快照侧缺口已补齐，外部备份待 #27 决定）
- [相册照片重要性小头](photo-importance-head.md)（开发机完成；CUFED 上训练的线性模型，挑照片看“重要”而不是“好看”；未接入相册服务，权重进产品前要先过模型许可规则）
- [相册回忆的选型与离线实验](photo-memories-offline-experiment.md)（进行中；40 个选型点的结论与数字、三道端到端闸门，8 个阶段完成 6 个，实验 NAS 待测）
- [相册回忆的团队图库主人评审（2026-12）](photo-memories-owner-review-2026-12.md)（完成第一轮；严格口径 78/106 没过；按错误类型修正后估算过线：两个图库主人复看 48/50，其余 5 个图库按旧答案推算；正式验收未做）
- [相册回忆的开源借鉴](photo-memories-prior-art.md)（完成；Ente、Immich、PhotoPrism、LibrePhotos 等的回忆做法与八条建议）
- [相册回忆的精读与新玩法](photo-memories-feature-review.md)（完成；参数的文献依据、竞品版图与借现有模块的新玩法）
- [相册人物与宠物的模型评估](photo-people-evaluation.md)（已冻结；人脸 YuNet + AuraFace，宠物个体 DINOv2-small）
- [相册证件与票据 OCR 模型评估](photo-ocr-model-evaluation.md)（完成；2026-10-30 定为 Qwen3.5-4B 的 Q4_K_M，需核对层；2026-11-09 补测 Xiaomi-OCR-0 不替换，并与业内做法对照；11-10 试过的几种额外核对都没有帮助；真实证件与银行回单未测）
- [相册文字识别的分流评估](photo-ocr-routing.md)（完成；用照片已有的向量判断哪些照片要读文字，PP-OCRv6 检测更差不用；目标召回 99%）
- [网页搜索的引擎实测](web-search-engines.md)（开发机完成；332 个引擎全部接入，各分类的用时与回答情况；百度与夸克受第一次错误测量影响；实验 NAS 待测）
- [设备镜像与 systemd-sysupdate 的验证](sysupdate-image-verification.md)（完成；ADR 0034 第 3 步，Debian 13 的 systemd 257 在 QEMU 中实测）
- [Qdrant 检索特性试验（1.20.0）](qdrant-retrieval-features.md)（完成；开发机试验，视频片段、文件块与照片各用哪些特性，照片何时可切换）
- [剪辑配乐在 NAS 上的节拍与副歌分析](montage-music-analysis.md)（开发机完成；配乐探针 P2，beat_this 的 ONNX 与上游逐个相同、节拍过门槛，副歌 4/9 没过门槛，同日用户改用 allin1，本文的做法留作退路；实验 NAS 未测）
- [Venus 成片页的预览画面：要不要预先转代理片](venus-cut-preview-proxy.md)（实测完成；#841，三套评测素材、实验 NAS 与 Windows Edge；默认做法与只转播不了的都不达标，全部预转达标但每套约 20 分钟；12-04 用户定全部预转，时间预算与硬件转码待定）
- [剪辑规划在 Hermes 定时任务里运行的验证](montage-hermes-probe.md)（已被取代；Hermes 探针 P1，两项必过都过了，M9 照它实施；2026-11-20 规划改为成员规划进程里的一次对话）
- [剪辑规划改成看图选片的试验](venus-pick-by-pictures.md)（完成；五批素材，两个模型的打分、去重与排片，三种长度要的镜头数）
- [Venus 本机导入要多久](venus-local-import.md)（Mac 部分完成；106 段 4K HEVC 约 3 秒读完，耗时看段数；Windows 与元数据库未测）
- [剪辑规划提示词的评测](videocut-plan-prompt.md)（调研 1–3 完成，2026-12-10 至 12-14；规则分步给没有可测的效果，程序取材料不变差、DeepSeek 上更省，`design` 放宽到 300 字后没有退回；结论写进[规格](../specs/videocut-plan-prompt.md)）
- [RK3588 部署迁移可行性（2026-11）](rk3588-deployment-feasibility-2026-11.md)（低端参考机的内核、安装、4B OCR 实测与 NPU 路线；ARM 构建代码未进入 `main`，见 #712）

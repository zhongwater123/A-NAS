# 功能规格

规格描述用户或系统可观察的行为，是实现和测试的共同依据。一个功能在存在多个状态、权限边界、失败路径或跨模块契约时创建规格。

## 索引

- [Web 错误提示与时间格式](web-errors-and-time.md)（implemented）
- [只读宿主机状态](read-only-host-state.md)（implemented）
- [Debian 只读宿主机状态](read-only-linux-host-state.md)（implemented）
- [Web 桌面宿主机状态](web-desktop-host-state.md)（implemented）
- [基础存储与共享](basic-storage-and-sharing.md)（implemented）
- [成员文件分享](member-sharing.md)（implemented）
- [相册与本地智能检索](photo-library.md)（partial）
- [动态照片](photo-motion.md)（implemented）
- [相册视频](photo-video.md)（implemented）
- [Web 相册界面](photo-gallery-ui.md)（implemented）
- [Web 桌面终端](web-terminal.md)（implemented，opt-in）
- [桌面状态栏与实时资源指标](host-metrics-status-bar.md)（implemented）
- [统一身份与文件授权](unified-identity-and-file-acl.md)（implemented）
- [容器管理（Docker MVP）](container-management.md)（implemented）
- [应用中心](app-center.md)（implemented）
- [本地控制台屏幕保护程序](local-console-screensaver.md)（implemented）
- [虚拟伙伴（大肥鱼）](virtual-companion.md)（draft）
- [开机动画](boot-ident.md)（implemented）
- [局域网 Web 访问](lan-web-access.md)（implemented）
- [互联网访问](internet-access.md)（implemented）
- [设置](settings.md)（implemented）
- [宿主机网络与手机直连热点](host-network-and-phone-hotspot.md)（implemented）
- [个性化](personalization.md)（implemented）
- [任务管理器](task-manager.md)（implemented）
- [系统健康](system-health.md)（implemented）
- [系统更新](system-update.md)（implemented；软件包设备与镜像设备）
- [设备温度与风扇](device-temperatures.md)（implemented）
- [头像与昵称](account-profile.md)（implemented）
- [重新启用与删除账号](account-enable-and-delete.md)（implemented）
- [系统快捷栏](system-rail.md)（implemented）
- [影视中心](media-center.md)（implemented）
- [音乐](music.md)（implemented）
- [问题反馈](feedback.md)（implemented）
- [传输中心](transfer-center.md)（implemented）
- [备份中心](backup-center.md)（implemented）
- [日志](logs.md)（implemented）
- [容量与大小的显示单位](size-units.md)（implemented）
- [AI 助手](ai-assistant.md)（implemented）
- [网页搜索](web-search.md)（implemented）
- [家庭中心：宝宝频道](family-center.md)（partial）
- [照片打分](photo-scoring.md)（implemented；可移除模块）
- [硬盘用途与数据卷冗余](disk-roles-and-redundancy.md)（partial）
- [家庭待办](family-todos.md)（implemented）
- [墨水屏（第一批：配对、客厅待办屏）](eink-screens.md)（implemented）
- [墨水屏（第二批：屏的岗位、宝宝、玄关、NAS 健康、VNAS 调屏）](eink-screens-second-batch.md)（implemented）
- [墨水屏访客模式](eink-visitor-mode.md)（draft）
- [剪辑中心](videocut-center.md)（implemented；首版，二次编辑见 ADR 0039，已被 Venus 的 ADR 0041 取代）
- [Venus](venus.md)（draft；剪辑中心按 PRD v3 改版的共用规则）
- [Venus 成片页](venus-cut.md)（draft；PRD M5–M9）
- [Venus v2 开始页及素材导入](venus-v2-import.md)（draft，v1.12）
- [Venus 开始页与准备页](venus-start-prepare.md)（draft；PRD M1–M4）
- [Venus 按画面选片](venus-pick-by-pictures.md)（partial；看图打分、去重、排片，三种成片长度）
- [Venus 精修页的推荐标签与搜索](venus-candidate-tags.md)（implemented；候选片段的标签，搜大词给对应标签的画面）
- [Venus 预览代理片](venus-preview-proxy.md)（draft；第 10a 步，素材上传后预转 720p 代理片）
- [剪辑规划提示词](videocut-plan-prompt.md)（implemented；规则、材料与答案格式怎样交给规划模型，上线前的验收见 #1224）
- [剪辑中心网页的 MVVM 分层](videocut-web-layers.md)（implemented；行为不变的重构，#1272）
- [共享工作区](shared-workspace.md)（partial；共享页面与 agent 修改）
- [相册回忆](photo-memories.md)（draft；离线实验中，相册服务未实现）

状态词取自各篇标题下的状态行，`make docs-check` 核对两处一致：`draft` 还没有实现，`partial` 实现了一部分（哪一部分写在状态行），`implemented` 已实现，`superseded` 已被替代。状态只表示规格的实现阶段。哪些功能已部署到 Experimental NAS、哪些实机验收未完成，统一记录在[当前状态](../status/CURRENT.md)，规格中不再重复。

## 使用方式

从 [`_TEMPLATE.md`](_TEMPLATE.md) 创建 `short-feature-name.md`，明确目标、非目标、场景和验收证据。规格实现后仍保留；行为被替代时标明状态并链接新规格。

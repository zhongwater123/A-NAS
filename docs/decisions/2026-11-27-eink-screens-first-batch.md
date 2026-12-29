# 墨水屏第一批怎么接入 A-NAS

状态：pending
更新时间：2026-12-23

## 问题

水墨屏原型已经在自己的服务端上跑通了待办屏等功能，真屏的固件也能定时醒来拉图、整机关电（[#503](https://github.com/zhongwater123/A-NAS/issues/503)、[#590](https://github.com/zhongwater123/A-NAS/issues/590)）。维护者问这些什么时候能接进 NAS 成为正式功能。接进来要先定几件实现前就绕不开的事：屏凭什么认出自己、令牌放在哪、图在哪画（已改写成 ADR 0042），以及分几批、先做哪批。行为写在[墨水屏规格](../specs/eink-screens.md)；墨水屏在 NAS 里的定位、分层与逐项上线清单在 [#687](https://github.com/zhongwater123/A-NAS/issues/687)。

## 已定（2026-11-27，用户）

- **在 A-NAS 里正式实现**，不把原型服务部署到 NAS 上凑合用。原型的 Python 代码不带过来，按规则用 Go 重写，测试照搬场景（与 [#503](https://github.com/zhongwater123/A-NAS/issues/503) 第 3 节一致）。
- **墨水屏是 NAS 的出口**：不拥有数据、不另定规则、不当操作入口；分内容、看板、墨水屏出口三层（[#687](https://github.com/zhongwater123/A-NAS/issues/687)）。
- **第一批只做两样**：配对一块屏（设备令牌）、客厅待办屏。原型里屏自己的数据（纸条、购物清单、垃圾日）不随第一批上，先在 #687 决定 NAS 要不要这些能力。
- **先提规格的 PR**，设置页等界面细节随实现的 PR 跟上。

## 待定

设备令牌放在哪、路由姿态、图在哪画三项碰到身份边界，改写成 [ADR 0042](../adr/0042-let-eink-screens-read-their-picture-with-device-tokens-the-family-service-keeps.md)（proposed），在那里定；本篇只留下排期与默认值。

### 1. 排期

建议按下面的顺序，每批一个 PR、各步骤单独提交，第一个合入的就从“配对”走到“屏上出现待办”（[跨组件的功能](../development/large-changes.md#跨组件的功能)）：

| 批次 | 内容 | 预计 |
|---|---|---|
| 规格 | 本篇与[规格](../specs/eink-screens.md) | 2026-11-27 |
| 第一批 | 设备令牌与 `device` 姿态、三条设备接口、刷新规则、看板的待办部分、出图、设置页配对；固件改成新路径 | 规格定下后约一周提 PR，随后在实验 NAS 上配对真屏验收 |
| 第二批 | 宝宝的今天（等 [#630](https://github.com/zhongwater123/A-NAS/issues/630)）、玄关岗位的待办部分、NAS 健康一行、VNAS 调屏（走 A-NAS 的工具审批） | 第一批合入后 |
| 待定义 | 全家留言、全家清单、家里的固定日程、热点上传二维码 | 在 [#687](https://github.com/zhongwater123/A-NAS/issues/687) 定下要不要做 |

### 2. 第一批的默认值

照原型，写在[规格的“第一批的默认规则”](../specs/eink-screens.md#第一批的默认规则)：白天 15 分钟来问一次；夜里 22:00–7:00 不刷（2026-12-22 起访客页到点是唯一的例外，见[访客模式的补充决定](2026-12-11-eink-visitor-mode.md#补充决定到点时夜里也换回2026-12-22用户)）；上屏的提前天数（证件 60、合同 45、其他 30）；最多 3 行；医疗类只写类别；屏名 1–6 个字。选项是全部保留，或逐项修改。

## 决定

待定。

## 关联

- [墨水屏规格](../specs/eink-screens.md)、[家庭待办规格](../specs/family-todos.md)
- [ADR 0042](../adr/0042-let-eink-screens-read-their-picture-with-device-tokens-the-family-service-keeps.md)（设备令牌、device 姿态、出图）
- [ADR 0012](../adr/0012-serve-the-web-desktop-on-the-lan-over-http-through-caddy.md)、[ADR 0029](../adr/0029-keep-the-baby-as-a-profile-and-channel-photos-in-the-shared-library.md)、[ADR 0040](../adr/0040-let-members-agents-edit-shared-pages-through-agent-tokens.md)
- [#503](https://github.com/zhongwater123/A-NAS/issues/503)、[#590](https://github.com/zhongwater123/A-NAS/issues/590)、[#630](https://github.com/zhongwater123/A-NAS/issues/630)、[#687](https://github.com/zhongwater123/A-NAS/issues/687)

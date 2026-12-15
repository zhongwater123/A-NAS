# 剪辑规划：这一轮的任务编号和 token 怎样不经过模型

状态：decided（2026-12-15：[#1180](https://github.com/zhongwater123/A-NAS/issues/1180) 写明“先实测，都不行就不做”，实测有一种可行；具体做法由实现的会话定，用户可以改）
更新时间：2026-12-15

## 问题

模型交每一步的答案时，要把第一条消息开头的任务编号和 token 抄进工具参数。抄错就白交一次：改动 6 的评测里，三种写法各 9 轮，共抄错 4 次（都改好重交了）。它们每轮都变，又在消息开头，后面的固定文字因此进不了模型服务的缓存。

token 不能去掉。成员平时的 VNAS 和规划实例是同一个 UID，共用 Hermes 目录；token 就是用来防它替成员交答案的。所以问题是：规划发起方（root）能不能把这两个值直接交给规划实例里的 MCP 服务器，同时平时的 VNAS 拿不到、也用不上。

## 选项

2026-12-15 实测：一次性的 spike 沙箱，真实的固定版 Hermes（`8fd9f706`），脚本化的假模型，没有付费调用，没有用演示机。

| 做法 | 结果 | 为什么 |
|---|---|---|
| **A** 环境变量：改配置，再让 Hermes 重启 MCP 服务器（`reload.mcp`） | 不行 | 值能传到，但整个规划进程共用一个 MCP 服务器。每次重启约 4.4 秒，会打断另一个会话正在进行的调用；那个会话接着也拿到新值，分不清是谁在交 |
| **B** MCP 调用的 `_meta` | 不行 | Hermes 只往里放 `progressToken`（`tools/mcp_tool_handlers.py`），不带会话编号，也没有配置能加 |
| **C** 只有规划实例读得到的目录 | 单独用不行 | 平时的 VNAS 读不到。但同一个规划进程里的其他会话（上一轮留下的、成片页助手的）也能用：上一轮的会话在下一轮开始后交的答案，带着下一轮的 token 被收下了 |
| **D** C，加上交之前问一次“这次调用是不是这一轮的” | **可行** | 见下 |

D 的问法是 MCP 自带的 elicitation：工具调用中途，服务器向客户端提一个问题。Hermes 把它变成审批请求，只发给**发起这次调用的那个会话**的客户端。规划发起方只对自己会话、自己这一轮答“可以”；别的客户端一律拒绝，这是它们原来就有的做法。Hermes 的回答里带不了内容，所以值仍要走目录。

### 平时的 VNAS 能不能拿到或用上

规划进行当中，用平时那个 VNAS 的终端工具逐项试：

| 途径 | 结果 |
|---|---|
| 放值的目录 | 沙箱里是空的挂载点；宿主机上的目录 `Permission denied` |
| 进程环境与 `/proc` | 看不到规划实例的任何进程（各有自己的 PID 命名空间）；值本来也不在环境变量里 |
| 剪辑中心的套接字 | 是个空文件，没有绑定；就算给它正确的任务编号和 token，也连不上 |
| MCP 配置 | 它的配置里没有剪辑的服务器；直接运行同一个服务器程序、对提问答“可以”，得到“这一轮已结束” |
| 规划实例的端口（同一个私有网络） | 连得上，但没有登录：`/api/sessions`、`/api/config` 401，`/api/ws` 403 |
| `/tmp` | 两个实例**共用**，所以值绝不能放那里 |
| 对话记录、日志 | 一轮结束后在 Hermes 目录、Host Agent 状态、`/run`、`/var/log` 里都搜不到 token。原来 token 写在消息里，留在 `state.db`，平时的 VNAS 读得到，只靠没绑定套接字挡着 |

### 换轮、重试、重启

- 同一个规划进程里的下一轮用自己的 token，不用重启；上一轮的会话再交，被拒。
- 失败后重试是新的一轮，有新的 token。
- 规划发起方中途退出，值会留下，但没有客户端能确认，交不了；它重新启动时先清掉。
- 一轮结束后 token 作废，剪辑中心照旧核对，回答 404。
- 客户端在提问时断开，服务器最多等 10 秒。不设上限时，下一轮的调用被 Hermes 排队压了 118.6 秒；设了以后整个等待 24.1 秒。

## 决定

采用 D：

1. 规划发起方在提交第一条消息前，把轮次编号、任务编号、token 写进 `/run/anas-videocut-planner/<账号>/round.json`（root 所有，成员的组只读；上级目录只有 root 能进），对话一结束、报告结果之前就删掉。
2. 只有规划单元绑定这个目录。打包时核对平时的 VNAS、定时任务和整理单元都没有绑。
3. MCP 服务器读到值，问一次，得到“可以”才带上任务编号和 token 交给剪辑中心。工具参数只剩 `answer`，模型多写的字段不理会。
4. 剪辑中心不变，照旧核对 token。
5. 提示词去掉任务编号、token、轮次，以及工具回答里“任务编号或 token 不对”那一条。目标秒数挪到材料前面，它之前的文字各轮相同。

实现的会话自定的默认值：等回答最多 10 秒；等不到时告诉模型“剪辑中心暂时连不上”；不是这一轮的调用告诉模型“这一轮已结束”；剪辑中心的 404 也这样说，因为模型改不了。

## 依据的限度

- 实测用假模型。真实模型按新文字规划得怎样，还没有评测。
- 管理员自己的 Web 终端在沙箱外、同一个 UID 下运行，可能从 `/proc` 看进规划实例的 MCP 进程。那是成员本人；原来的 token 在他自己的 `state.db` 里，同样读得到，所以没有变弱。
- 成片页助手的工具仍由模型带 token，不在这次范围内。
- 依赖 Hermes 把 elicitation 发给发起调用的会话。升级 Hermes 时要重测：两边的测试读同一份录下的请求 [`plan-round-confirm.json`](../../internal/videocut/domain/testdata/plan-round-confirm.json)，但它发现不了 Hermes 自己改了行为。

## 关联

- 架构：[剪辑中心的规划会话](../architecture/videocut-planning-session.md#2-规划发起方anas-videocut-plannerservice)、[剪辑中心技术设计](../architecture/videocut-center.md#规划)；[ADR 0024](../adr/0024-run-a-sandboxed-hermes-agent-per-member.md)
- 代码：`ai/assistant/videocut-planner.py`（`hand_round`、`Hermes.confirms`）、`ai/assistant/anas_videocut_mcp.py`（`confirmed`）、`scripts/lib/assistant-units.sh`
- 测试：`ai/tests/test_videocut_planner.py`、`ai/tests/test_videocut_mcp.py`（`test_the_members_everyday_vnas_cannot_submit` 等）

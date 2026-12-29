# 剪辑中心的规划会话

状态：accepted（用户 2026-11-20 [决定](../decisions/2026-11-20-montage-planning-as-a-vnas-session.md)），已实现（[#608](https://github.com/zhongwater123/A-NAS/pull/608)），2026-11-20 部署到实验 NAS 并完整出片一次
更新时间：2026-12-25

剪辑任务走到规划时，由成员自己的 VNAS 在后台规划。首版剪辑中心的任务分两步（大纲、挑节拍），看文字描述，两个方案；Venus 的任务从 2026-12-25 起[按画面选片](../specs/venus-pick-by-pictures.md)，看关键帧，一个方案，见[按画面选片的一轮](#按画面选片的一轮)。本文是交给 VNAS 的那一段：谁发起、在哪个进程里跑、云端看到什么、怎样等它结束、怎样重试、VNAS 怎样学习。剪辑中心其余部分（任务、步骤、简报与答案的校验、填槽、渲染、存回相册）不变，见剪辑中心的[实施方案](videocut-center.md)。

它取代原来借成员定时任务单元跑一轮的做法（`montage_round.py`、规划令牌与领取回执、定时任务里的规划任务）。原因见[决定记录](../decisions/2026-11-20-montage-planning-as-a-vnas-session.md)与[调查](../investigations/2026-11-19-montage-job-stalls-on-the-experimental-nas.md)。

## 不变的规则

- **云端只看到规划要用的**：首版的任务只有文字与结构化数据（本地 Qwen 写的卡片描述，号码已遮掉；节拍；音乐段落；成员的要求），没有图片。Venus 的任务另有选片用的关键帧，由剪辑中心拼成图、规划发起方按规划授权发出，图上只写“段/拍”编号（用户 2026-12-25 [决定](../decisions/2026-12-25-venus-pick-by-pictures.md)）。两种都没有原片、文件名、地点，也没有能取到原片的文件路径。规划进程里没有看图、看视频、读文件、终端、相册与桌面的工具，模型不能自己再要别的画面，提示词改变不了这一点。
- **VNAS 是成员自己的**：规划在成员的沙箱里、以成员的身份、带着成员的记忆与技能运行；规划对话留在成员的 VNAS 历史里。
- **授权**：只有成员在场时登记过规划授权（7 天、5 轮，文件代理写在 Host Agent 自己的状态目录里），后台才为他发起规划。剪辑服务拿不到任何成员实例的凭据。
- **只有成员能改变结果时才停下等成员**（2026-11-25 用户[决定](../decisions/2026-11-25-montage-planning-retries.md)，取代 #514 的“模型可能已被调用就不再自己重来”）：规划没有完成是临时故障或模型出错，系统 1 分钟后自动重来，同一个任务对同样的输入最多 3 轮；仍没有完成，任务以“失败”结束（`plan_failed`），桌面提示写明原因，成员一键重新规划。

## 组成

### 1. 规划进程：`anas-assistant-plan@<账号>`

成员平时的 VNAS 是 `anas-assistant@<账号>`（`hermes serve`）。规划进程是同一个沙箱里的第二个 `hermes serve`：

- 由 `scripts/lib/assistant-units.sh` 从 `anas-assistant@.service` 生成，与定时任务、整理单元同法：同样的挂载（同它们一样不绑定伙伴的套接字，没有窗口）、同一个 Hermes 主目录（记忆、技能、对话记录共用）、同一个私有网络与模型桥（`JoinsNamespaceOf=anas-assistant-net@%i.service`），端口换成 9120（`ANAS_ASSISTANT_CHANNEL=plan`，`assistant-start.sh`）。生成时核对每处替换都生效，模板变了在打包时失败。
- **工具在进程级固定**：`HERMES_TUI_TOOLSETS=videocut,memory,skills`。`hermes serve` 不能按单次对话收窄工具，工具组整个进程一致，所以只能用一个单独的进程。模型只拿到 `memory`、`skill_manage`、`skill_view`、`skills_list`、剪辑交答案的 3 个工具（两步规划的 `videocut_submit_outline`、`videocut_submit_shots`，按画面选片的 `videocut_submit_film`；[#1177](https://github.com/zhongwater123/A-NAS/issues/1177) 起取材料的 2 个不再给模型）与[成片页助手](venus-assistant.md)的工具。工具表整个进程一致，所以每种对话都看得到另外几种的工具；交错了由剪辑中心按不合格退回。
- **简报不能太长**：Hermes 把超过 50,000 个字符的 MCP 工具结果存成文件，只给模型看开头 1,500 个字符（固定版本的 `tools/budget_config.py`、`tools/tool_result_storage.py`），规划进程没有读文件的工具；模型的上下文按 128,000 token 配置（`managed-config.yaml`）。目录更长时，计算 Worker 交得出简报，规划仍做不成。
- **自己的托管策略**：`managed-plan/` = 普通托管策略加上剪辑的 MCP 服务器（`videocut-mcp.yaml`），把 `skills.creation_nudge_interval` 设为 1，每次规划结束都复盘；`agent.image_input_mode` 设为 `native`，附在对话里的图片才会进模型（其他进程仍是 `text`）。Host Agent 按它写 `members/<账号>/config-plan.yaml`，单元绑定成 Hermes 的 `config.yaml`。原来的 `managed-cron/` 与 `config-cron.yaml` 只为规划而有，一并去掉，定时任务单元回到普通策略。
- **只有它绑定剪辑套接字**（`/run/a-nas-videocut-assistant/assistant.sock` → 沙箱内 `/run/anas-assistant-videocut/videocut.sock`）；成员平时的 VNAS、定时任务与整理单元都不绑定。
- **自己的入口**：`anas-assistant-planapi@.socket`（`/run/a-nas-assistant-plan/<账号>.sock`，root 0600）与 `anas-assistant-planapi@.service`（`systemd-socket-proxyd --exit-idle-time=45s 127.0.0.1:9120`），由 `anas-assistant-api@` 的两个单元生成。连接来了才起进程，没有连接 45 秒后退出（`StopWhenUnneeded=yes`）。Host Agent 与 `anas-assistant-api@.socket` 一样为每个有 VNAS 的成员启用这个套接字；账号停用时连同 `anas-assistant-plan@` 一起屏蔽，删掉密钥时停下。
- 与成员平时的 VNAS 可以同时运行；两个进程同时写同一主目录的记忆与技能，实测没有丢失。

### 2. 规划发起方：`anas-videocut-planner.service`

root 的长驻服务（`ai/assistant/videocut-planner.py`），取代唤醒服务里的规划部分（`cron-waker.py` 只留成员的定时任务）。用 AI 助手运行环境的 Python（有 `websockets` 与 `openai`）；与模型网关、唤醒服务一样只在保存了密钥时运行，Host Agent 随密钥启停。每 15 秒看一次。

1. **找要规划的**：剪辑服务的记号（`/run/a-nas-videocut/plans/<账号>`，只读）、规划授权（只认 root 所有、他人不可写的文件）、账号在用且有 VNAS。全机同一时间只规划一个。领取前再核对规划授权，跳过已过期、撤销或更换的授权。已消失的记号跳过；领取明确答 `no_plan_wanted` 时，本次继续检查下一位成员，不等待下一次循环。
2. **领取一轮**：在剪辑服务的助手套接字上 `POST /v1/rounds/claim`。规划发起方以 root 连接，请求带 `X-A-NAS-Account: <账号>`；剪辑服务只对 UID 0 的对端认这个头（套接字目录只有 root 进得去，沙箱里绑定的对端都是成员 UID），其余对端照旧按 UID 认成员。
3. **开对话**：先确认模型网关应答（`GET /v1/models`，不花 token），连 `/run/a-nas-assistant-plan/<账号>.sock`，用 Hermes 自己的登录（`/auth/password-login`，密码是 Host Agent 写的实例密钥，`/var/lib/a-nas-host/assistant/tokens/<账号>.env`，只认 root 所有的文件），再走 `/api/ws` 的 JSON-RPC：`client.capabilities {server_requests: true}`、`session.create`、`session.title`（“剪辑规划 · <项目名> · <轮次编号>”，项目名和轮次编号随领取的回答带来。同一项目的重试使用不同轮次编号，避免 Hermes 拒绝重名）。然后报 `POST /v1/rounds/<轮次>/started`，`runRef` 是对话的存储编号（`stored_session_id`）；记下开始后才 `prompt.submit`，没记下开始（这一轮已作废或任务取消了）就不提交，模型不会被调用。开对话之前，发起方先用领取时拿到的任务编号与 token 在同一个套接字上取第一步的材料（`/v1/tools/brief`），取不到就不开对话；这一轮已作废或任务已取消时报 `abandon`（`unreachable`），不算规划失败。第一条消息由 `ai/anas_videocut/prompts/` 的固定片段按领取回答里的模板名拼成（拼法见[剪辑中心技术设计](videocut-center.md#规划)，发起方不认的模板名不开对话）：只填检查过的目标秒数，`$materials` 处放第一步的材料，圈在 `<videocut_data>` 块里并声明是素材，不是指令；每条消息只放当前这一步的规则。消息怎样拼见[决定记录](../decisions/2026-12-14-videocut-plan-materials-in-messages.md#消息怎样拼)。
   **任务编号和 token 不经过模型**（[2026-12-15 的决定](../decisions/2026-12-15-videocut-round-credentials.md)）：提交第一条消息前，发起方把它们写进 `/run/anas-videocut-planner/<账号>/round.json`，对话一结束就删掉。这个目录只有规划单元绑定（沙箱里是 `/run/anas-assistant-videocut/round`），由单元启动时建好：没有它的规划进程是升级前启动的，这一轮按连不上（`unreachable`）作废，等它空闲停下后再试。MCP 服务器每次交答案前先读它，再用 MCP 的 elicitation 问发起这次调用的会话“是不是这一轮的”。发起方只对自己会话、自己这一轮答“可以”，所以同一个进程里别的会话（上一轮的、成片页助手的）交不了；服务器最多等 10 秒。
4. **逐条发消息，等它结束**：一直连着，收事件直到这条消息的 `message.complete`。然后问剪辑中心下一步：`/v1/tools/shots-brief` 给出数据，说明大纲已收下，在同一个会话里发第二条（第二步的材料、规则和样例）；第二步收下后还有下一版时，再取第一步的材料，发下一版的两条，规则不再说。剪辑中心回答大纲没收下、这一轮已结束或任务取消时，不再发，这一轮报 `complete` 并附上原因。整轮所有消息合计至多 60 分钟（超时先 `session.interrupt`），在剪辑中心的 65 分钟之内，剩下不到 1 分钟时不再发下一条，按超时报；Hermes 发来的审批请求，除了上面这一种，一律答 `{"choice": "deny"}`（实测不应答也是拒绝，这里明确拒绝），别的服务器请求答“不处理”。报完结果后再连着，等后台复盘的 `review.summary`，至多 150 秒（复盘在断开约 20 秒后会被回收）。两条消息之间 Hermes 会起一个后台复盘，被下一条消息取消（`agent/turn_facade.py`），不用处理。连接断了、进程崩溃、超时或两条消息之间两次都取不到材料（隔 10 秒再取一次），都算这一轮结束，按结果报告。
5. **报结果**：`POST /v1/rounds/<轮次>/end`，`result` 是 `complete`、`error`（附错误原文）、`timeout` 或 `interrupted`；提示词没交进去（模型网关不应答、登录不了、规划进程没有交接目录、对话建不起来）报 `abandon`，`failure` 写明是连不上（`unreachable`）、出错（`error`），还是 DeepSeek 拒绝了密钥（`key_refused`：确认网关时 `GET /v1/models` 回 401 或 403，[#952](https://github.com/zhongwater123/A-NAS/issues/952) P0-9）。
6. **轮数**：规划发起方自己数它发起的对话，按授权（账号与签发时间）记在自己的状态目录（`/var/lib/anas-videocut-planner/state.json`），不再要成员目录里的回执。提示词交进去之前先记一轮，进程中途死掉也不会少记；模型在整轮的所有消息里都没调用过剪辑工具、对话也没有完成的，退回这一轮；发起方自己取材料不算。

### 3. 剪辑中心

- 一轮就是一次对话：`rounds.run_ref` 记对话编号，成员的 VNAS 历史里能找到它。
- 剪辑工具与答案校验不变（`/v1/tools/*`，按 `jobId` 与 token）。交答案的工具有三个：`videocut_submit_outline`、`videocut_submit_shots`，和按画面选片的 `videocut_submit_film`；参数都只有 `answer`，任务编号和 token 由 MCP 服务器带上；两个 brief 路由由发起方调，剪辑中心不分是谁调的，也照样记下调用时刻，所以 20 分钟的空闲时限从发起方取材料时开始算。
- 一轮的时限按[原来的规则](../../internal/videocut/app/planning.go)：领取后 5 分钟没开始就作废；开始后距最后一次调用工具 20 分钟、或开始后 65 分钟仍没结束，就结束。

### 按画面选片的一轮

领取回答里的模板是 `venus-pictures-v1` 时，这一轮分三步，下一步做什么由剪辑中心说（`POST /v1/pictures/next`）。接口、字段与校验见[规格的技术设计](../specs/venus-pick-by-pictures.md#规划发起方与剪辑中心)，这里写和上面不同的地方。

1. **打分、去重**：规划发起方（`videocut-planner.py` 的 `Pictures`）取拼图，直接经模型网关问模型，不开 VNAS 对话，也就不带成员的记忆，图片不留在对话记录里。答案存在剪辑中心，同一批画面、同一版提示词、同一个模型不再问，所以重新生成、换歌、断线重来都从缺的那一步接着做。
2. **先报开始，再问模型**：这两步要几分钟，而领取后 5 分钟没开始的一轮会作废。所以第一次问模型之前就报 `started`（`runRef` 为空）并计一次授权，对话开好后再报一次，补上对话编号。两步都已存过时，只在对话开好后报一次。报过开始之后出错用 `end`，不用 `abandon`；模型一句也没答过的退回这一次授权。
3. **排片**：开对话，拼图逐张用 `image.attach_bytes` 附上，再提交一条文字消息（`prompts/venus-film.md`）；模型调 `videocut_submit_film` 交答案，收下后 `next` 回答 `done`，没有第二条消息。凭据照旧不经过模型。
4. **剪辑中心收下的答案自带依据**：`film` 的请求给出去时，剪辑中心把这一轮定好的长度、配乐、留下的画面与分数、模型名存在这一轮名下（`plan_briefs`）；答案按它校验，收下时连它一起存成 `pick` 步骤的结果。后面填卡位、成片页读配乐、导出都只读这一份。
5. **清理图片**：Hermes 把附上的图存成成员主目录里的 `images/upload_*.jpg`。规划发起方把 Hermes 回答的文件名（`name`）记进轮次目录的 `uploads.json`；规划单元停下时，`videocut-uploads.py` 以成员身份按名单删，成员自己传的图不动。
6. 三步各自连续 3 次不合格就结束这一轮；整轮 60 分钟、任务试过 3 轮、授权 5 轮都照下面的规则。

### 4. 重试

按原因处理，替代唤醒服务按次数翻倍到 1 小时的退避：

| 结果 | 处理 |
|---|---|
| 剪辑中心没有要规划的任务 | 不算失败，不退避，删记号 |
| 暂时连不上（规划进程起不来、登录时连不上、模型网关不通、领取后 5 分钟没开始） | 不计轮数；2、4、8 分钟后再试，之后每 15 分钟 |
| DeepSeek 拒绝了密钥（确认网关时回 401 或 403，`key_refused`） | 不计轮数；任务立即失败，不再等也不重试：重试改不了密钥。剪辑中心第一版的任务停在 `plan_failed`，错误写“VNAS 的密钥无效，请管理员在“设置 → VNAS”中检查（…）”；Venus 作品失败为“服务中断”，并带 `cause: vnas_key_refused`，成片页多一行请管理员检查密钥（[#952](https://github.com/zhongwater123/A-NAS/issues/952) P0-9） |
| 剪辑套接字不通（领取不了） | 发起方自己等 2、4、8、15 分钟再领。同次检查中前一位没有任务、后一位领取时无法连接，等待时间仍按连续失败递增；有成员新登记了授权就立即再试 |
| 规划进程或发起方出错（异常、协议不符、登录被拒；或对话开始后、模型调用剪辑工具前就出错或超时） | 不计授权的轮数；任务算试过一轮，1 分钟后自动重来 |
| 模型调用过剪辑工具、没交完（含对话中断、超时、只交回一部分） | 计授权的轮数；任务算试过一轮，1 分钟后自动重来，已收下的大纲与方案保留 |
| 答案连续 3 次不合格 | 剪辑中心在第 3 次结束这一轮，告诉模型“这一轮到此为止”；计授权的轮数，任务算试过一轮，1 分钟后自动重来，新的一轮重新计数 |
| 同一个任务对同样的输入试满 3 轮仍没有完成 | 任务以“失败”结束（`failed`，原因 `plan_failed`），错误写“规划试了 3 轮都没有完成：<最后一轮怎样结束>”；桌面提示“没有剪成”；成员点“重新规划”从停下的地方接着规划，又有 3 轮 |
| 两个方案都交了 | 计授权的轮数 |

这里有两种轮数：**授权的轮数**由规划发起方按成员的授权数（7 天 5 轮，几个任务共用），保护成员不在场时调用云端模型的次数；**任务试过的轮数**由剪辑中心按任务、规划轮次与输入数（`maxPlanRounds`，3 轮），决定什么时候不再自动重来。2026-11-25 之前停在 `vnas_unknown`、`plan_invalid`、`plan_error` 的任务，成员点“重新规划”照旧接着规划；之后不再有任务停在这三个原因。

试过的轮数由剪辑中心按任务的轮次算（`rounds` 的状态与 `failure`，`internal/videocut/app/planning.go` 的 `awaitPlan`）：结束了的一轮、或开始前规划出错的一轮算试过，连不上的不算；最近一轮是 `key_refused` 时任务直接失败。重试的等待（`retryWait`）只看成员最近一次登记授权与剪辑服务这次启动之后结束的轮次：成员一做会登记授权的操作（开始、重新规划、去掉素材、重试分析、重剪），或装了新版本（服务重启），等待就清掉，任务一分钟内再要一轮；试过的轮数不因此清零。任务页写明在等什么、几分钟后再试：“VNAS 正在规划”“VNAS 暂时连不上，N 分钟后再试”“规划没有完成，1 分钟后自动重来”。

## 学习

- **读**：规划对话照常带着成员的记忆与技能进系统提示。
- **写**：规划进程里的后台复盘与平时对话一样运行；每次规划结束都复盘（`creation_nudge_interval: 1`），被退回的原因、摸索出的做法写成技能，下次规划直接用。实测复盘在受限进程里写出了技能。
- **成员的反馈**：规划对话留在成员的 VNAS 历史里，成员打开它说“开场太快了”，用的是平时的 VNAS（工具齐全，因为是成员本人在说），复盘照常记下。之后再加“剪辑偏好记录”（挑了哪一版、重新规划时的新要求），作为下一步。
- **风险**：卡片描述里可能有画面里的外来文字，复盘可能把它写进记忆或技能（用户已接受，同 2026-10-15 对普通对话的决定），成员在“记忆”页查看与删除。

## 测试

- **规划链路的系统测试**（带真实运行环境时，`ai/assistant-spike/system-test.sh` 的 “A Venus film” 一段）：一部 Venus 成片从素材走到时间线。真实的部分：相册对两段视频的分析、剪辑服务的六个步骤、FFmpeg Worker 取帧、规划发起方、Hermes 与规划进程、`videocut_submit_film`。替身只有模型：AI Worker 用它自带的假模型，计算 Worker 的替身每 8 秒切一张卡片（`scripts/system-test.sh`），`fake_model.py` 打分、分组、排片。曲库是测试现做的三首测试音，照[安装曲库](../runbooks/install-videocut-catalog.md)的脚本装。检查：每个画面只打一次分；低分的与重复的不给排片；拼图进了对话；少一个画面的答案被退回、改好后收下；两分多钟的模型调用等得到；时间线每小节一个镜头；对话带标题留在历史里；复盘写出技能；模型只拿到规定的工具；授权只计一次；任务的临时画面已删；规划单元停下后这一轮的图片已删、成员自己的还在。用真实内容（`ANAS_SYSTEM_TEST_AI=real`）时这一段跳过：真模型描述不了测试画面。首版的两步规划没有系统测试：它的页面与接口已删除，建不起任务。
- **契约测试**：按画面选片的一轮，两边读同一份样例 [`picture-rounds.json`](../../internal/videocut/domain/testdata/picture-rounds.json)；[领取时没有任务的回答](../../ai/tests/fixtures/videocut-no-work.json)也共用，核对状态码与错误码。两步规划的成功领取、简报、答案、填槽请求、选段还没有共用的样例。
- 单元测试：按画面选片的一轮（`ai/tests/test_videocut_pictures.py`，在 `make ai-sdk-test` 中用真实的 openai SDK 问假的模型网关，也核对系统测试的脚本化模型认得产品的提示词；剪辑中心一侧 `internal/videocut/app/venuspictures_test.go`、`venusfilm_test.go`）、规划发起方（`ai/tests/test_videocut_planner.py`，假的剪辑套接字、登录、模型网关与 JSON-RPC；每步的材料一条消息、卡片描述里像指令的文字留在数据块里、大纲没收下不发第二条、出两版、整轮时限、任务编号和 token 不进消息、只确认自己这一轮）、MCP 服务器（`ai/tests/test_videocut_mcp.py`：平时的 VNAS、别的会话、上一轮的都交不了；`make ai-sdk-test` 在真实的 MCP SDK 下再测一遍提问）、剪辑服务的 root 对端与账号头（`internal/videocut/protocol/socket_test.go`）、重试与等待说明（`internal/videocut/app/planning_test.go`），密钥被拒时 Venus 作品立即失败（`internal/videocut/app/venusplan_test.go`），规划发起方认得剪辑中心生成的编号（`internal/videocut/app/planner_ids_test.go`）。

## 关联

- 规格：[Venus 按画面选片](../specs/venus-pick-by-pictures.md)
- 决定：[2026-11-20 剪辑规划交给 VNAS 的方式](../decisions/2026-11-20-montage-planning-as-a-vnas-session.md)、[2026-12-25 按画面选片与三种长度](../decisions/2026-12-25-venus-pick-by-pictures.md)、[2026-12-14 材料由发起方放进消息](../decisions/2026-12-14-videocut-plan-materials-in-messages.md)、[2026-12-15 每条消息只放当前这一步的规则](../decisions/2026-12-15-videocut-each-message-one-step.md)、[2026-12-15 任务编号和 token 不经过模型](../decisions/2026-12-15-videocut-round-credentials.md)
- [ADR 0024](../adr/0024-run-a-sandboxed-hermes-agent-per-member.md) 决定 10（会话闸门）
- 验证脚本：开发机实测用的 spike 沙箱（`ai/assistant-spike/run.sh`），规划进程与四项检查写进系统测试
- 代码：`internal/videocut/app/planning.go`、`internal/videocut/protocol/assistant.go`、`internal/videocut/protocol/socket.go`、`ai/assistant/videocut-planner.py`、`ai/assistant/anas_videocut_mcp.py`、`scripts/lib/assistant-units.sh`、`internal/hostops/linux/assistant.go`、`deploy/systemd/system/anas-videocut-planner.service`

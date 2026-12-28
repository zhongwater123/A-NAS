# 参与 A-NAS 开发

本页写给开发者。AI Agent 从 [AGENTS.md](AGENTS.md) 开始；它是唯一的项目指令文件，本页与它不一致时以它为准。

## 按任务选运行环境

开发机是你编辑代码的电脑。文档里提到“宿主机”时，先看它承载什么：运行 WSL2 或 Colima 的宿主机是你的电脑；A-NAS 的 Host Agent 管理的是真实设备上的 Linux 系统。日常预览用 Fake 模式模拟后者。

| 我要做什么 | 在哪里开始 | 怎样算完成 |
|---|---|---|
| 第一次打开网页桌面 | Linux 或 Windows 的 WSL2 终端按[快速开始](README.md#快速开始)运行；Mac 在本机终端按 [Colima 预览](docs/development/environments/macos.md#fake-预览)启动并初始化测试管理员 | 在本机浏览器打开预览地址，用测试账号进入桌面 |
| 跑完整检查（默认） | 提交改动后，在检出根目录按[共享开发服务器上的门禁步骤](.agents/skills/check-on-shared-server/SKILL.md#步骤)把提交拷到服务器上运行 | 记录 `PASS`、提交号和拷回本机的日志路径；失败时记录失败项和同一份日志 |
| 服务器连不上时在 Windows 上跑完整检查 | 在检出根目录打开 **Git Bash**，按 [Windows 完整检查步骤](.agents/skills/check-in-wsl/SKILL.md#步骤)启动；测试在 WSL 的 ext4 副本里执行 | 记录 `PASS` 和日志路径；失败时记录失败项和同一份日志 |
| Mac 上检查改动 | 在本机终端按 [macOS 运行检查](docs/development/environments/macos.md#运行检查)把任务交给 Colima 虚拟机 | 记录实际通过的目标；ARM64 完整门禁受 Qdrant 限制，需要全量结果时用 Windows/WSL 或 CI |
| 复测共享模型，或本机资源不足 | 按[共享开发服务器](docs/development/environments/shared-dev-server.md#申请账号)向维护者申请个人账号，在服务器的个人工作目录检出待测提交 | 用指定输入复现结果，留下提交号、输入清单和运行命令 |
| 改了文件权限，自动测试 Linux 账号、ACL 或 Samba | 在有 Docker 的开发环境按 [Root 集成测试](docs/development/testing.md#root-集成测试)构建并启动一次性 Debian 容器；创建账号和修改 Samba 配置都在容器内执行 | 对应测试通过，能报告哪个提交通过了检查 |
| 验收已安装版本的 Web 与 SMB 共享 | 先按[前提与停止条件](docs/runbooks/provision-v1.0.1-experimental-storage.md#前提与停止条件)核对实验 NAS 和可丢弃的测试数据；已安装设备直接做同页的[功能验收](docs/runbooks/provision-v1.0.1-experimental-storage.md#功能验收)，用浏览器与 SMB 客户端访问 | 记录设备版本、测试账号和两种客户端的读写结果 |

## 开发环境

产品的 Go 服务面向 Linux。Windows 开发机用 WSL2，macOS 用 Colima，依赖装在虚拟机自己的目录里。初次使用已登记的机器，从[开发机 A 的环境检查](docs/development/environments/windows.md#日常使用)、[开发机 B 的运行检查](docs/development/environments/windows.md#运行检查)或[开发机 C 的配置](docs/development/environments/macos.md#配置)开始。使用新机器或发现配置变化时，按[环境登记说明](docs/development/LOCAL_ENVIRONMENT.md#登记开发环境与已知问题)更新记录。

- Go 版本见 `.go-version`，模块路径是 `github.com/zhongwater123/A-NAS`（[ADR 0001](docs/adr/0001-use-go-for-product-services.md)）。
- Node 版本见 `.nvmrc`，网页桌面用 React、TypeScript、Vite 与 npm lockfile（[ADR 0003](docs/adr/0003-use-react-typescript-for-web-desktop.md)）。
- 相册的本地 AI Worker 用 Python，模型、运行环境与评估见 [AI 开发与评估](docs/development/ai-development.md)。
- 构建需要 gcc（cgo SQLite）。

## 在本地运行

用模拟的宿主机启动内嵌网页桌面的产品服务。`ANAS_HOSTSTATE_MODE` 没有默认值：开发时写 `fake`，NAS 上由 `anas-api.service` 设为 `agent`，不设置时服务拒绝启动。

```bash
make web-build
ANAS_HOSTSTATE_MODE=fake go run ./cmd/anas-api
```

- 浏览器打开 `http://127.0.0.1:8080/`。服务只监听回环地址，可用 `ANAS_HTTP_ADDR` 换成其他回环地址与端口。全部变量及其校验见 [`cmd/anas-api/config.go`](cmd/anas-api/config.go)，接口契约见 [OpenAPI](api/openapi.yaml)。
- 终端默认关闭，要测试时加 `ANAS_TERMINAL=enabled`。本地模拟模式下 Shell 以开发进程用户运行，边界见[终端规格](docs/specs/web-terminal.md)。
- 桌面上的“Docker”应用在模拟模式下使用确定性的 Fake 容器；连接真实 Docker 需要容器代理，见 [ADR 0009](docs/adr/0009-use-docker-engine-through-a-dedicated-container-agent.md) 与[安装手册](docs/runbooks/install-container-agent.md)。
- 只改前端时运行 `cd web && npm run dev`，Vite 把 `/api` 和 `/healthz` 代理到本地的 Go 服务。
- 同时开几套预览栈、互不登出：Windows 上用 [fake-preview](.agents/skills/fake-preview/SKILL.md)，macOS 见 [Colima 预览](docs/development/environments/macos.md#fake-预览)。

## 检查

Windows 和 macOS 从上方[任务表](#按任务选运行环境)选对应的平台步骤。已配齐工具的原生 Linux 开发环境在检出根目录执行：

```bash
make check
```

`make check` 运行全部门禁：接口契约，前端的类型检查、lint、测试与生产构建，格式，文档，运维脚本与工作流，第三方收录核对，Go vet、golangci-lint 与测试，漏洞公告，Python lint 与 AI Worker 测试，最后构建四个 Linux 命令和 Debian 软件包。构建产物写入被 Git 忽略的 `build/`。

改了哪类文件要跑哪些检查（纯文档、接口契约、网页代码、并发代码、服务单元与权限），以 [AGENTS.md 的“验证”](AGENTS.md#验证)为准；各项检查的细节、系统测试与 CI 见[测试与验证](docs/development/testing.md)。提交前可以运行 `make secrets-check`，用 Gitleaks 检查有没有提交密钥。

## 提交与 PR

- `main` 只能经 PR 合并，必须通过 CI 的三项检查：“Project checks”、“Go tests with the race detector”与“System test (Debian 13, systemd)”；分支要先与 `main` 同步。
- 只能用合并提交合并，不能 squash 或 rebase，PR 里的各个提交原样进入 `main`。合并后 GitHub 自动删除 PR 的分支。
- 一个功能或里程碑默认一个 PR。同一次评审或试用发现、适合一起评审和验证的小修放进同一个 PR，按可单独回退的改动拆提交，集中推送走同一轮 CI。不同目标的工作可从 `main` 单开 PR 并行评审，不必等前一个合入。
- 提交信息用英文，格式为 `type(scope): summary`，常用的 type 有 `feat`、`fix`、`docs`、`test`、`build`、`refactor` 与 `ci`；正文写清为什么这样改。
- PR 解决某个 issue 时，在描述里写 `Closes #编号`。只解决了一部分时，把剩下的写成新的 issue，PR 仍然关闭原来的 issue，不留下没关联的 PR。
- 动手处理已有的 issue 之前，先看有没有开放的 PR 或新推送的分支在做同一件事（`gh pr list`、`git fetch`）；开 PR 之前再看一次。几个会话常常同时处理同一批 issue。接手别人的 PR 或 issue 时，先在原处留言，写明由谁接手、从哪个提交开始。
- PR 描述列出作者自行决定、没问过维护者的默认值与取舍（上限、阈值、措辞、行为），维护者可以只改其中一条。
- PR 与 issue 的描述先写结论和它对用户的意义，再讲机制；用词照[文档的写入规则](docs/README.md#写入规则)：工作单位叫 issue、子 issue，不叫“票”，产品概念只用[领域语言](CONTEXT.md)里的词。
- 推送前先 `git fetch`：维护者可能已经在 GitHub 上点过“Update branch”，或已经合并了 PR。先把远端合并进来再推，不强制推送（叠放 PR 的变基除外，见下）；PR 合并后才写的提交另开 PR。
- 开着的 PR 只在最后一次合入 `main` 时改 `docs/status/CURRENT.md`；`main` 已经改了同一条时，以 `main` 为准，只补自己新增的事实。几个分支常在同一条上冲突，解完还要重跑文档检查。
- 合入 `main` 后，把自己新加的数据库迁移步骤排到已有步骤之后：数据库只记跑过几步（`user_version`），插在中间的步骤在已升级的设备上不会运行。
- 编译产物、模型与测试素材不提交进仓库。要刷写或安装到设备上的放本仓库的 Release，标签写成 `<组件>-<版本>` 并标为预发布；模型、运行环境与测试素材放 [A-NAS-assets](docs/development/testing.md#测试素材)。
- 新加的接口操作要有一个经检查的成功响应，响应里的状态码都要在契约里声明，否则 `make test` 失败；`internal/httpapi/testdata/` 的两份清单只减不增，不能为了通过往里加行。怎样补，见[服务端的契约测试](docs/development/api-contract.md#服务端的契约测试)。
- 提交前对照[文档路由的“何时更新”](docs/README.md#路由)核对本次差异。行为、操作步骤、开发环境或验证范围有变化时，同一 PR 更新对应文档，在 PR 描述链接到改动处并附验证结果。只有实现细节或依赖版本变化且现有说明仍准确时，简述依据即可。评审者按链接核对下一位开发者能否复现。

### 什么问题值得修

修复也会带来新缺陷和要维护的代码。2026-12-28 统计此前 30 天：674 个修复提交净增的产品代码与新功能一样多，其中 543 个没写由什么引出；抽样看，被修复替换的行里 38% 上一次也是修复写的，同一批文件的平均水平是 19%。所以动手之前先看值不值得。加固、性能改进与界面小修同样按本节，不只是类型为 `fix` 的提交。

- **开 PR 的条件：** 每项修复至少满足一条，在描述的开头逐项写明是哪一条、证据在哪里。同一个 PR 里别的修复达标，不能带上不达标的。
  1. **有人遇到了。** 成员或开发者在使用中遇到，或实验 NAS 的日志里出现过。写明时间与出处，或链接 issue。评审意见和 agent 自己找出来的不算这一条，按下面两条判断。
  2. **平常使用就会碰到。** 在真实浏览器里操作运行中的产品（Fake 预览也算）、在系统测试中或在实验 NAS 上，按成员平常的用法复现，并写出步骤；靠注入故障、延迟或特意安排先后顺序才出现的不算。性能问题写出系统测试或实验 NAS 上测得的耗时或占用，合成的请求次数不算。
  3. **后果严重。** 会丢失或损坏成员的数据（写到错误的位置也算）、泄露数据、越权，让成员以为已经保存或删除而实际没有，或让检查、验收误报通过。可以只用测试复现，但测试要真的造成这个后果，并写明平常怎样会触发、成员损失什么。只凭推理的，以及页面已经如实说明“结果未知”的，不算。
- **不满足条件的只记下来，不开 PR。** 例如只在断网、回复迟到或中途重启时出现，重试或刷新就能恢复的问题。在这次审查的索引 issue 里写一行：现象、触发条件、代码位置。以后有人遇到，再拿出来修。
- **同类问题再次出现时，先改共同的原因。** 要改的代码上一次也是修复写的，或同一种问题又出现在另一个面板、另一个服务里，就先在描述里写明共同原因。能改公用的做法就改公用的，同时删掉各处自写的处理；工作量大就写成 issue 交维护者定，不逐处补。
- **没有指明缺陷的任务，交付的是清单。** 试用、审查、“继续优化”一类任务，开始前写明范围与何时停。找到的问题按上面的条件分好，由维护者挑选后再修；维护者明确要求边找边修时，也只修满足条件的。
- **测试与修复相称。** 通常一两个用例，去掉修复时会失败；同一行为不在几层各测一遍。
- **不受本节限制：** 维护者点名要修的问题、`main` 的检查失败、依赖的安全公告，以及还没合入的 PR 修改自己新写的代码（顺手改 `main` 上已有的问题不算）。能被利用的安全问题按[评审](#评审)一节私下交给维护者，不写进清单。

### 评审

- **评审没有意见、检查全绿，还不等于可以合并。** 评审结论写明读了什么、跑了什么、没查什么；描述、规格和工具回答里说的行为，要能指到产生它的代码。改存储、更新、权限或写文件的 PR 另外回答四个问题，并在交付前由没参与编写的会话再评一次：
  - 服务端已经做了，回应却丢了，再试一次会怎样？
  - 保存失败时，页面怎样说，用户填的内容还在不在？
  - 读取失败会不会被当成“没有”？
  - 用户确认时，状态已经变了会怎样？
- 评审前先读改动路径上的各级 AGENTS.md，评审工具也一样。
- **Codex 评审：** 每次推送后在 PR 里留言 `@codex review`，等它评完当前的头提交，再逐条处理。交付前列出还没标为解决的讨论，逐条回复：

  ```bash
  gh api graphql -F n=<PR 编号> -f query='query($n:Int!){repository(owner:"zhongwater123",name:"A-NAS"){pullRequest(number:$n){reviewThreads(first:100){nodes{isResolved comments(first:1){nodes{url}}}}}}}' \
    --jq '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved | not) | .comments.nodes[0].url'
  ```

- 处理完意见后在原讨论串写明改了什么、对应提交和验证；不改或暂缓则说明理由和去向。讨论标为解决不替代这条回复。
- 交付前核对远端 `main` 和 PR 当前的头提交，记录该提交的必需检查结果。更新分支或推送后重新核对，不沿用旧提交的绿色结果。检查未结束可以请人评审，但应注明仍在验证，并跟进到结果出来。
- 按字节数与近期修改次数（`git log --since`）衡量文件，不只看行数：超长的行让行数失真，改得最频繁的文件也是并行分支最常冲突的地方。
- 提新 issue 前先查开放的评审索引 issue（[#159](https://github.com/zhongwater123/A-NAS/issues/159)、[#267](https://github.com/zhongwater123/A-NAS/issues/267)、[#319](https://github.com/zhongwater123/A-NAS/issues/319)、[#357](https://github.com/zhongwater123/A-NAS/issues/357)）及其子 issue。范围内已有的 issue 用新证据重新定级，不因为已有 issue 就略过；结构上的热点即使已有 issue，也在评审总结里点出。
- 子代理或工具报出的高严重度问题，先自己复现核实再行动。
- **偶发失败先登记再重跑：** 当天在 issue 或调查里记下运行链接、测试名与报错，不能只重跑了事。先当成产品的问题查，再看是不是两个 PR 合在一起的真冲突，最后才怀疑测试（[并行](docs/development/testing.md#并行)）。修偶发失败的 PR 优先合入。
- 评审或试用时发现、这次不修的问题，合并前写成 issue。
- 安全问题不写成公开 issue：交给维护者以私有的安全公告草稿记录，写缺陷与修复方向，不写利用步骤。

### 叠放 PR

改动大到一个 PR 评审不了时，可以拆成几个相互依赖的 PR，后一个以前一个的分支为基：

- 下面一层的三项 CI 检查都通过后，才能开上面一层。本地跑不了系统测试时，等 CI 的结果。
- 最多两层：下面一层在评审，上面一层是草稿。下面一层合并后，上面一层才转为正式 PR，这时才能开再上面一层。
- 依赖别的 PR 时，以它的分支为基，不把它的提交复制到自己的分支。
- 下面一层合并后，GitHub 删除它的分支，把上面一层改基到 `main`；作者把上面一层与 `main` 同步，CI 重跑。
- 下面一层改动后，由作者给上面各层变基、重跑 CI，并更新 PR 描述里的依赖与提交。本地叠了更多分支时，在最上面的分支运行 `git rebase --update-refs <新的基>`，中间各层的分支一起移动，再用 `git push --force-with-lease` 推送。

### 跨组件的功能

几个进程或服务接力完成的功能（例如剪辑中心：网页、剪辑服务、相册、Worker、Hermes），按下面做。2026-11-19 剪辑中心第一次实机验收时，8 个 PR 各自测过、各自评审过，接起来却在实验 NAS 上停了两处，每处都要用户跑 root 脚本才查清（[调查](docs/investigations/2026-11-19-montage-job-stalls-on-the-experimental-nas.md)）。

- **先通一条最简的链路**：第一个合入 `main` 的里程碑就从入口走到结果，中间各段可以是最简实现或替身；之后的 PR 往上加，每个合入后整条链路仍能走通，并有一个自动测试走它。
- **接缝有负责人**：规格或技术设计为每条跨进程接缝写明哪个 PR 或谁负责、两边的格式在哪里定义；两边的测试读同一份样例（[跨进程契约](docs/development/testing.md#跨进程契约)）。评审改了接缝一侧的 PR，要核对另一侧。
- **先实测再设计**：设计依赖第三方运行环境的行为（进程怎样起停、调度、超时、重试，例如 Hermes 的定时任务与会话），动工前在真实运行环境里实测；结果与几种做法的取舍写进决定记录或研究文档，交用户定。
- **合完再整体跑一次**：一组 PR 全部合入、交给部署之前，在合并后的 `main` 上跑一次带真实运行环境的系统测试（例如 AI 助手与剪辑规划要设 `ANAS_SYSTEM_TEST_ASSISTANT_RUNTIME`），再在实验 NAS 上先用最小样本走一遍（[验收手册](docs/runbooks/accept-features-on-experimental-nas.md#前提与风险)）。
- **卡在哪要看得见**：规格写明每一步在等什么、页面怎样说；管理员不用 root 就能看到任务停在哪一步、为什么、等了多久（[规格模板](docs/specs/_TEMPLATE.md)的“边界与失败”）。
- **合并列车期间冻结**：一组相互依赖的 PR 依次合入期间，只有负责合并的人改这些分支；别的改动等列车合完，或先和负责人商量。

## 版权

仓库保留所有权利，见 [README 的“版权”一节](README.md#版权)。贡献者授权的做法还没定，见[版权人与贡献者授权](docs/decisions/2026-11-17-copyright-holder-and-contributor-grants.md)。

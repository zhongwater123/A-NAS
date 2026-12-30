# 开发环境

日常编辑、Fake 预览与小范围测试优先在本机运行。完整门禁、race 测试、系统测试和长时间的评估默认放到[共享开发服务器](environments/shared-dev-server.md)；模型已在服务器上，或本机的空间、内存不足时，也把计算放到那里。改了什么要跑哪些检查，见[按改动选检查](testing.md#按改动选检查)。

## 按任务选运行环境

开发机是你编辑代码的电脑。文档里提到“宿主机”时，先看它承载什么：运行 WSL2 或 Colima 的宿主机是你的电脑；A-NAS 的 Host Agent 管理的是真实设备上的 Linux 系统。日常预览用 Fake 模式模拟后者。

| 我要做什么 | 在哪里开始 | 怎样算完成 |
|---|---|---|
| 第一次打开网页桌面 | 空的 Windows 电脑先[装好 WSL 与工具](environments/windows.md#从空电脑开始)；Linux 或 Windows 的 WSL2 终端按[快速开始](../../README.md#快速开始)运行；Mac 在本机终端按 [Colima 预览](environments/macos.md#fake-预览)启动并初始化测试管理员 | 在本机浏览器打开预览地址，用测试账号进入桌面 |
| 跑完整检查（默认） | 提交改动后，在检出根目录按[共享开发服务器上的门禁步骤](../../.agents/skills/check-on-shared-server/SKILL.md#步骤)把提交拷到服务器上运行 | 记录 `PASS`、提交号和拷回本机的日志路径；失败时记录失败项和同一份日志 |
| 服务器连不上时在 Windows 上跑完整检查 | 在检出根目录打开 **Git Bash**，按 [Windows 完整检查步骤](../../.agents/skills/check-in-wsl/SKILL.md#步骤)启动；测试在 WSL 的 ext4 副本里执行 | 记录 `PASS` 和日志路径；失败时记录失败项和同一份日志 |
| Mac 上检查改动 | 在本机终端按 [macOS 运行检查](environments/macos.md#运行检查)把任务交给 Colima 虚拟机 | 记录实际通过的目标；ARM64 完整门禁受 Qdrant 限制，需要全量结果时用 Windows/WSL 或 CI |
| 原生 Linux 上跑完整检查 | 配齐工具后，在检出根目录运行 `make check`；各目标的内容见[静态检查](testing.md#静态检查) | 记录 `PASS` 和提交号；失败时记录失败项和日志 |
| 复测共享模型，或本机资源不足 | 按[共享开发服务器](environments/shared-dev-server.md#申请账号)向维护者申请个人账号，在服务器的个人工作目录检出待测提交 | 用指定输入复现结果，留下提交号、输入清单和运行命令 |
| 改了文件权限，自动测试 Linux 账号、ACL 或 Samba | 在有 Docker 的开发环境按 [Root 集成测试](testing.md#root-集成测试)构建并启动一次性 Debian 容器；创建账号和修改 Samba 配置都在容器内执行 | 对应测试通过，能报告哪个提交通过了检查 |
| 验收已安装版本的 Web 与 SMB 共享 | 先按[前提与停止条件](../runbooks/provision-v1.0.1-experimental-storage.md#前提与停止条件)核对实验 NAS 和可丢弃的测试数据；已安装设备直接做同页的[功能验收](../runbooks/provision-v1.0.1-experimental-storage.md#功能验收)，用浏览器与 SMB 客户端访问 | 记录设备版本、测试账号和两种客户端的读写结果 |

## 在本地运行

用模拟的宿主机启动内嵌网页桌面的产品服务。`ANAS_HOSTSTATE_MODE` 没有默认值：开发时写 `fake`，NAS 上由 `anas-api.service` 设为 `agent`，不设置时服务拒绝启动。

```bash
make web-build
ANAS_HOSTSTATE_MODE=fake go run ./cmd/anas-api
```

- 浏览器打开 `http://127.0.0.1:8080/`。服务只监听回环地址，可用 `ANAS_HTTP_ADDR` 换成其他回环地址与端口。全部变量及其校验见 [`cmd/anas-api/config.go`](../../cmd/anas-api/config.go)，接口契约见 [OpenAPI](../../api/openapi.yaml)。
- 终端默认关闭，要测试时加 `ANAS_TERMINAL=enabled`。本地模拟模式下 Shell 以开发进程用户运行，边界见[终端规格](../specs/web-terminal.md)。
- 桌面上的“Docker”应用在模拟模式下使用确定性的 Fake 容器；连接真实 Docker 需要容器代理，见 [ADR 0009](../adr/0009-use-docker-engine-through-a-dedicated-container-agent.md) 与[安装手册](../runbooks/install-container-agent.md)。
- 只改前端时运行 `cd web && npm run dev`，Vite 把 `/api` 和 `/healthz` 代理到本地的 Go 服务。
- 同时开几套预览栈、互不登出：Windows 上用 [fake-preview](../../.agents/skills/fake-preview/SKILL.md)，macOS 见 [Colima 预览](environments/macos.md#fake-预览)。

## 登记开发环境与已知问题

首次在一套环境中开发时，先查下表和对应的平台页，参考同类环境已有的记录。如果是新机器，在表中加一行，并在平台页登记实际验证过的配置。如果已有这台机器，直接更新原条目。同一台机器的后续会话共用这份记录。

- **登记实际状态。** 在机器条目写上核验日期、系统与架构、WSL 或虚拟机版本、工作目录，以及影响构建或测试的工具版本、权限或资源限制。环境变化后，更新受影响的字段和验证结果。
- **把踩过的坑写到下一位会找的地方。** 记录触发条件、可识别的报错或现象、有效做法，以及用什么命令确认已恢复。仅这台机器会遇到的问题写在机器条目；同类环境都可能遇到的写在平台页的公共章节。例如两台 Windows 机器共用一份[检出换行说明](environments/windows.md#windows-检出换行)。尚未确认的原因标为待验证。
- **让记录随修复交接。** 在解决问题的同一 PR 更新对应平台页；单独配置开发机时可提文档 PR。已有调查或操作手册时链接原文。账号接入和凭据由维护者单独交接。

| 已登记环境 | 状态与已知问题 |
|---|---|
| 开发机 A：`E:\A-NAS`、WSL Ubuntu 24.04、用户 `anas-dev` | [Windows 与 WSL](environments/windows.md) |
| 开发机 B：`D:\A-NAS`、WSL Ubuntu 26.04 | [Windows 与 WSL](environments/windows.md) |
| 开发机 C：macOS、Colima `anas` ARM64 虚拟机 | [macOS 与 Colima](environments/macos.md) |
| 共享开发服务器：WSL2 Ubuntu 24.04，多人共用 | [共享开发服务器](environments/shared-dev-server.md) |

产品的 Go 服务面向 Linux。Windows/WSL 与 macOS/Colima 在虚拟机自己的目录中安装依赖和构建；具体同步命令见对应环境文档，宿主与虚拟机不共用 `node_modules`。所需版本以 [Go 版本](../../.go-version)、[Node 版本](../../.nvmrc)、[Go 模块](../../go.mod)、[Web 锁文件](../../web/package-lock.json)、[Makefile](../../Makefile) 和各工具锁文件为准；机器表记录已安装状态。构建另需 gcc（cgo SQLite）。选用 Go 与 React 的原因见 [ADR 0001](../adr/0001-use-go-for-product-services.md)、[ADR 0003](../adr/0003-use-react-typescript-for-web-desktop.md)。

## 共享开发服务器

申请账号、机器情况、在上面运行门禁与评估的做法和已知问题，见[共享开发服务器](environments/shared-dev-server.md)。验证设备驱动、实盘或已安装服务时，使用对应的[实验 NAS 运行手册](../runbooks/README.md)。

## 按任务阅读

| 任务 | 权威位置 |
|---|---|
| 检查、Qdrant 依赖、Root 集成测试、系统测试与 CI | [测试与验证](testing.md) |
| 编辑 API、生成类型和响应校验 | [API 契约开发](api-contract.md) |
| 模型测试、AI 运行环境、数据集与评估 | [AI 开发与评估](ai-development.md) |
| Windows Fake 预览与会话隔离 | [fake-preview](../../.agents/skills/fake-preview/SKILL.md) |
| macOS Fake 预览 | [Colima 预览](environments/macos.md#fake-预览) |
| 实验 NAS 身份、SSH 指纹、密钥和连接配置 | [SSH 运行手册](../runbooks/bootstrap-experimental-nas-ssh.md) |
| 用开发者账号（`dev-<缩写>`）连接实验 NAS | [接入说明](experimental-nas-access.md) |
| 暂存、安装和回滚实验 NAS 服务 | [实验存储运行手册](../runbooks/provision-v1.0.1-experimental-storage.md) |

## 关联

- [项目开发规则](../../AGENTS.md)
- [文档路由](../README.md)

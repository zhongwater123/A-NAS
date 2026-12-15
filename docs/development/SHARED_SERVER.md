# 共享开发服务器规则（AGENTS.md 配套）

本仓库的所有 AI/编码工具在 A-NAS 共享开发服务器上工作时，除根 `AGENTS.md` 外还必须遵守本文。开工和收尾都要运行 `anas-doctor`；它只读检查，不会改数据。

## 1. 机器与权限

- 主机：Windows 11 Pro，HP Pro Tower 288 G9 E，i7-13700 16C/24T，31.7GB RAM。
- WSL2：Ubuntu 24.04 + systemd；分配 24 vCPU / 28GB，swap 约 40GB（16GB vhdx + 8GB/16GB 额外文件）。
- 热盘：D: NVMe；WSL 的 `ext4.vhdx`、home、Docker 都在这里。
- 冷盘：E: 机械盘，挂载为 `/srv/cold`；只放模型/数据集/归档等冷数据。
- 账号：独立 `dev-*`，仅有公钥 SSH，**没有 sudo/root**；`anas-devs` 组。
- **Docker 组等同 root**：只操作自己的容器/镜像，禁止用 Docker 绕过权限隔离访问他人数据。
- 不修改系统服务、防火墙、账号、`.wslconfig`、swap、WSL 配置；需要时找管理员。

## 2. 工作时间与告警

- 工作时间：**工作日 08:45–18:15**。
- 非工作时段（工作日 18:15–次日 08:45、周末、节假日）：**所有告警只入队**，下一个工作日 08:45 后合并为一条摘要。
- 团队成员不应自行往群里发消息；告警由服务器统一队列和摘要处理。
- 长任务超过 12 小时会收到一次提醒；请说明用途，完成后及时结束。

## 3. 重任务与门禁

- 重门禁必须用 `anas-gate`；它提供 **3 个槽位**，多人可并行。
- 以下重型目标会独占全部槽位，期间其他人的门禁排队：
  `system-test`、`root-integration-test`、`image-test`、`release-key-test`、`image`、`release`
- 看门禁占用：`anas-gates` 或登录横幅；不要直接并行跑 `make check`。
- 大内存任务（模型转换/导出、系统测试、镜像构建）必须用 `anas-heavy <命令>`：
  - 单机一把锁，一次只跑一个；
  - `anas-heavy status` 查看占用；
  - `anas-heavy -n <命令>` 不等待直接失败（脚本里用）。
- 低优先级后台任务用 `anas-batch`；它运行在 `anas-batch.slice`（CPU/IO 权重低，MemoryHigh 8G），OOM 时优先被牺牲。
- 不要直接跑全量 `go test ./...` / 全量并行构建来和整台机器争资源；先跑相关单测，最后再走门禁。

## 4. 存储：热/交换/冷分层

| 数据 | 位置 | 规则 |
|---|---|---|
| 代码、活跃构建、Docker、当前工作集 | `~/`（WSL home，NVMe） | 只放热数据；不要让 home 无限增长 |
| 成员互传、临时交换 | `/srv/share/<你的账号>/` | 14 天自动清理；不要放长期数据/密钥 |
| 模型、数据集、归档、大文件 | `/srv/cold/`（E 机械盘） | 冷数据默认位置；建议按 `/srv/cold/models/<用途>` 或 `/srv/cold/datasets` 组织 |
| 临时文件 | `/tmp` | 可随时清理；不要放需要保留的结果 |

- 大目录迁移用 `anas-cold-move <目录>`：复制到 `/srv/cold/models/...`，原路径留软链接，工具不用改路径。
- 在 home 里发现 >1GB 的模型、数据集、归档输出，应主动迁到 `/srv/cold`。
- 在 home 里不要长期保留 CI 产物、下载包、模型缓存副本。
- 当前服务器建议：home 控制在约 30GB 内；可再生缓存（Go/npm/uv/pip）控制在约 5GB 内。
- 没有硬性人均配额，但有软阈值和巡检；超过阈值会被提醒，不要等磁盘告警。

## 5. 用完回收

每次任务结束前：

1. 停掉后台任务、tmux、临时服务、预览服务器。
2. 结束并删除自己的测试容器/镜像/卷。
3. 运行 `anas-clean` 预演；确认后 `anas-clean --apply` 清理构建产物，`anas-clean --docker` 清理悬空 Docker 资源。
4. 大文件/模型归档到 `/srv/cold`。
5. 确认 `anas-gate` / `anas-heavy` 已释放。
6. 再跑一次 `anas-doctor`，确认 home/缓存/长任务/容器无异常。

不要删除他人的 home、容器、进程或数据；不要用 `pkill -u` 之类伤及他人的命令。

## 6. Docker 与测试镜像

- 容器命名：`dev-<你的账号>-<用途>`；重容器加 `--memory` / `--cpus` 限制；用完 `docker rm`，镜像不用就删。
- 共享测试镜像：`anas-images` 查看；共享标签 `anas-systemd:trixie*` **不要修改、不要删除**。
- 自己分支改了镜像输入时，用仓库脚本构建 `anas-systemd-<你>:<主题>`，用完删除。
- 需要 `--privileged` 的只能是仓库受控测试脚本（system-test、root-integration、image-test 等）；不要在日常命令里随意用 privileged。
- 不要挂载 `/var/run/docker.sock`、`/`、`/etc`、`/home` 等宿主敏感路径；Docker guard 会告警。
- Docker 日志轮转已配置；不要往容器里塞长期日志。

## 7. 常用自助命令

- `anas-doctor`：开工/收尾自检（home、缓存、大文件、长任务、容器、磁盘）
- `anas-usage` / `anas-activity`：资源/在线/谁在跑什么
- `anas-report`：历史和用量报告
- `anas-storage`：存储用量
- `anas-images`：共享测试镜像状态
- `anas-rules` / `anas-help`：规范和命令索引
- `anas-clean`：清理构建产物/Docker
- `anas-cold-move`：冷数据迁机械盘
- `anas-gate` / `anas-heavy` / `anas-batch`：门禁/大任务/低优先级任务

## 8. 服务器自动化（不要手动改）

服务器已有这些维护机制，agent 不要修改或绕过：

- Windows watchdog + 5 分钟 `watchdog guard` 自愈。
- 每半天 health review、每工作日 08:45 Markdown 摘要。
- 每月备份恢复演练。
- Docker guard：异常/特权容器告警。
- 告警统一队列、非工作时段静默、工作日摘要。
- 这些机制由管理员维护；发现问题请报告，不要自行重启 WSL 或修改配置。

## 9. Agent 工作流

开工：

1. `git status`，确认分支/基线；读本文件和任务涉及的局部 `AGENTS.md`。
2. `anas-doctor`，处理已有的大文件/缓存/长任务/容器。
3. 选对执行通道：门禁 `anas-gate`，大内存 `anas-heavy`，低优先级 `anas-batch`。

收尾：

1. 结束后台进程/服务/容器。
2. 清理构建产物和临时文件；大文件迁 `/srv/cold`。
3. 确认 gate/heavy 释放。
4. `anas-doctor` 复查。
5. 汇报做了什么、留下了什么、是否还有未处理项。

禁止：

- 直接 `sudo`、重启 WSL、重启 Docker/systemd、改防火墙/账号/配置。
- 向团队群发消息（告警由服务器统一处理）。
- 杀他人进程、删除他人数据、修改共享镜像标签。
- 把密钥/token/密码写进共享目录或提交到仓库。

## 10. 已知环境事实

- `/srv/cold` 是 E: 机械盘，容量大但随机 IO 慢；只放冷数据。
- WSL 的磁盘在 D:，D 盘空间有限；home 增长会直接挤压 WSL/D。
- 共享测试镜像、Docker 数据和构建缓存都占热盘；不要长期保留不用的镜像/构建缓存。
- 大任务并发会把 load 打满，影响其他人的门禁和 SSH 体验；一律走排队机制。
- 服务器无 per-user 内存硬上限，采用预抢占（systemd-oomd / 低优先级 slice）；因此更需要主动控制大任务。

## 依赖缓存共享

服务器提供 `/srv/cache` 作为全员共享的依赖下载缓存（属组 `anas-devs`，setgid + 默认 ACL，所有新会话自动生效）：

| 缓存 | 路径 | 说明 |
|---|---|---|
| Go module | `/srv/cache/go-mod` | `GOMODCACHE`，跨用户复用已下载模块 |
| npm | `/srv/cache/npm` | `npm_config_cache`，共享 tarball 缓存 |
| uv | `/srv/cache/uv` | `UV_CACHE_DIR` |
| pip | `/srv/cache/pip` | `PIP_CACHE_DIR` |

- `GOFLAGS` 追加 `-modcacherw`，保证多用户写入共享模块缓存。
- **`GOCACHE` 仍按用户独立**：Go 测试缓存可能依赖用户环境，先不跨用户共享。
- **`node_modules` 仍按 checkout 独立**：共享的是 npm tarball 缓存，不是安装树。
- 不要删除 `/srv/cache` 下的内容；共享缓存超过约 8G 时应报告管理员清理。
- 旧的 per-user 缓存（如 `~/go/pkg/mod`、`~/.npm`）确认共享缓存已工作后可手动清理，释放磁盘。
- 运行 `anas-doctor` 可查看当前共享缓存大小。

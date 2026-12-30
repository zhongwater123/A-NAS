# 测试与验证

本文维护检查目标、测试依赖与覆盖范围。机器配置从[开发环境入口](LOCAL_ENVIRONMENT.md)选择；变更需要执行哪些检查，以 [AGENTS.md](../../AGENTS.md#验证) 为准，下表把它展开。左栏链接的是那个目录的约定，动手前先读。

## 按改动选检查

| 改了什么 | 本机先跑 | 开 PR 前还要 |
|---|---|---|
| 文档 | `make docs-check` | 只改了文档时到此为止（哪些文件算文档见 [CI](#ci)） |
| 网页 [`web/`](../../web/AGENTS.md) | `cd web`，然后 `npx vitest run src/<文件>`、`npm run typecheck`、`npm run lint` | 界面变了，在浏览器里打开 [Fake 预览](LOCAL_ENVIRONMENT.md#在本地运行)，走一遍改到的流程，把预期与结果写进 PR。改文案先用 `git grep` 搜原文，规格与测试里的一起改 |
| 接口契约 [`api/`](../../api/AGENTS.md) | `make api`，再跑受影响的 Go 与网页测试 | `make check`；生成的文件一起提交 |
| Go（[各目录的约定](../../AGENTS.md#局部规则)） | `go test ./internal/<包> -run <名称>`；改了并发另跑 `make race-test` | `make check` |
| Python [`ai/`](../../ai/AGENTS.md) | `cd ai && python3 -m unittest <模块>`、`make ai-lint` | 改了与 Go 或 Hermes 的接缝，两边的测试都跑（[跨进程契约](#跨进程契约)） |
| 单元、软件包、维护脚本 [`deploy/`](../../deploy/AGENTS.md) | `make ops-check` | `make check`；交部署前跑[系统测试](#系统测试) |
| `Makefile`、CI、`scripts/`、`tools/` | `make ops-check` 或对应的 `go test ./tools/<名称>` | `make check` |

- 提交前都运行一次 `make fmt`。同时改了几类，各行都要做。
- 完整门禁默认在共享开发服务器上跑（下表）。还没有账号、本机也没配齐工具时：先跑“本机先跑”一栏，开草稿 PR 让 CI 跑完整的检查，全绿后转为正式 PR，并在描述里写明本机没跑哪些。CI 全量一轮十几分钟（2026-12-29）。

## 运行入口

| 任务 | 执行步骤 |
|---|---|
| 完整门禁、race 测试（默认） | [check-on-shared-server](../../.agents/skills/check-on-shared-server/SKILL.md) |
| Windows/WSL 完整门禁（服务器连不上时） | [check-in-wsl](../../.agents/skills/check-in-wsl/SKILL.md) |
| macOS/Colima 检查与当前限制 | [macOS 环境](environments/macos.md#运行检查) |
| Fake 模式界面预览 | Windows 用 [fake-preview](../../.agents/skills/fake-preview/SKILL.md)，macOS 用[Colima 预览](environments/macos.md#fake-预览) |
| systemd 系统测试 | [system-test](../../.agents/skills/system-test/SKILL.md) |

`make check-steps` 执行 `make check` 的检查目标；后者依赖 Git，并在符合发布条件时写入部署校验清单。开发机上 `make check` 以 `make -k` 运行这些目标，一步失败后继续运行其余各步，一次报出全部失败；CI 把 Makefile 的 `CHECK_FLAGS` 设为空，在第一个失败处停止。直接运行 `make check-steps` 时同样加 `-k`。记录实际目标、失败项和日志位置；纯文档检查或缺依赖跳过的测试不能作为完整门禁证据。

`make test` 与 `make race-test` 带 `-count=1`，每个测试都实际运行。不带它时，源码没变的包由 Go 的构建缓存直接回答 `ok (cached)`，而 CI 每次都恢复这份缓存：2026-11-30 两个必需的测试作业各有 97 个包中的 37 个没有运行，11-27 的一次 `main` 推送是 75 个，结果都来自 11-26 存下的缓存。缓存的结果只认源码，看不到 runner 的工具与内核、当天的日期，也不会再碰一次偶发失败的测试。开发时反复跑一个包，直接用 `go test ./internal/<包>`，缓存照常生效；门禁的日志里出现 `(cached)` 就不是完整的门禁证据。

`make test` 还要 PyPI 与能建 venv 的 `python3`（与 `make ai-sdk-test` 一样要 `ensurepip`，见[静态检查](#静态检查)）：它把固定版本的 Schemathesis 装进 `build/schemathesis`，给 `internal/httpapi` 的[服务端的契约测试](api-contract.md#服务端的契约测试)用。CI 与共享开发服务器上是 Python 3.13。

### 并行

- `make check-steps` 同时运行 `CHECK_JOBS` 个目标，`CHECK_JOBS=1` 逐个运行；默认值、输出方式与负载上限 `CHECK_LOAD` 见 Makefile 中 `check-steps` 的说明。一个长目标运行期间日志没有新行，它结束时才整段打印。最后列出每个目标的秒数，从慢到快，最后一行是全程（[`scripts/check-times.sh`](../../scripts/check-times.sh)）。
- 负载上限让同一台机器上两个会话的门禁轮流启动目标。2026-11-25 在开发服务器上，两个不带这个上限的门禁同时运行时，一条平时 2 秒的 Web 用例超过了 20 秒。
- 4 个目标同时运行时内存峰值约 5 GB（开发服务器上限 14 个 CPU 时各进程常驻内存之和），逐个运行约 3 GB。内存不到 8 GB 的环境（WSL 默认只有主机的一半）给 `CHECK_JOBS=2`，峰值与逐个运行相当。
- 目标之间真实的先后写在 Makefile 里，原因写在依赖旁的注释中。新加的目标若读写别的目标的产物，同样写明依赖，不靠列表顺序。
- Web 测试同时运行 4 个测试文件（`web/vite.config.ts` 的 `maxWorkers`），`VITEST_MAX_WORKERS` 改变一次运行的数目。一个文件里的用例仍逐个运行，所以最慢的文件决定 Web 测试的下限：用例不要等真实的时长，用假时钟或等它真正等待的条件。
- 并行与负载会暴露竞态，可能在测试里，也可能在产品里。先看产品一侧的错误与日志：下载续传偶尔失败，查明是产品的缺陷（[调查](../investigations/2026-12-25-download-resume-during-write.md)）。确认是测试自己的竞态再改测试，例如看到套接字文件就去连（文件在 bind 时出现，比 listen 早）：等就绪的条件，不等固定时长，也不放宽时限。

相册行为测试的 [`newService`](../../internal/photos/helpers_test.go) 复制本次测试用迁移生成的空 Catalog，每例仍各有数据库文件、照片目录和时钟。检查首次打开、升级或退回的用例直接打开空目录或旧库，不走这份预备 Catalog。

## Qdrant 测试依赖

向量索引的测试（`internal/vectorindex` 与相册的同步）运行 [`deploy/qdrant/qdrant.json`](../../deploy/qdrant/qdrant.json) 固定的 Qdrant 二进制。在 Linux x86_64 开发环境中先运行一次 `scripts/fetch-qdrant.sh`：它下载官方压缩包，核对大小与 SHA-256，把二进制留在 `build/qdrant/<sha256>/`。测试默认取这个位置，也可以用 `ANAS_QDRANT_BINARY` 指定。缺少二进制时这些测试跳过；设 `ANAS_QDRANT_REQUIRED=1` 时改为失败，CI 就是这样设的。ext4 副本不带 `build/`，复制后再把 `build/qdrant` 一并复制过去，或在副本中重新获取。

清单目前固定 Linux x86_64 包。ARM64 Linux 上经 binfmt 注册的 x86_64 模拟（qemu-user-static 或 Rosetta）运行同一个二进制，开发机 C 的做法见 [macOS 环境](environments/macos.md#运行检查)；[`scripts/check-dev-env.sh`](../../scripts/check-dev-env.sh) 检查二进制是否已获取、binfmt 是否已注册。完整检查须设置 `ANAS_QDRANT_REQUIRED=1`，缺失依赖就失败；该标志不会让不兼容的二进制变得可运行。读取及跳过逻辑见 [`vectorindextest`](../../internal/vectorindex/vectorindextest/vectorindextest.go)。

## 墨水屏字体

墨水屏的图用 Debian 软件包 `fonts-noto-cjk` 的 Noto Sans CJK 画（`/usr/share/fonts/opentype/noto`，`a-nas-host` 依赖它）。`internal/eink` 的绘图测试和 `internal/httpapi` 的墨水屏契约测试需要它：WSL 与 Colima 虚拟机里用 `sudo apt-get install -y --no-install-recommends fonts-noto-cjk` 安装。缺字体时绘图测试跳过，契约测试改为检查取图得到 `503`；设 `ANAS_EINK_FONTS_REQUIRED=1` 时改为失败，CI 就是这样设的。

## 真实编解码器的测试

12 个测试用真实的 FFmpeg 与 libheif 检查转码与抽帧、音频解码、HEIC、动态照片、几种视频编码和剪辑用的操作：`internal/ffmpegworker` 的 `TestRealFFmpeg`、`TestRealFFmpegAudio`、`TestRealHEIF`，剪辑的取帧、渲染片段、合成成片与采样 `TestRealFFmpegFrames`、`TestRealFFmpegRangesJoin`、`TestRealFFmpegFilm`、`TestRealFFmpegPortraitFilm`、`TestRealFFmpegSparseSourcesSlowed`、`TestRealFFmpegSamples`（[#864](https://github.com/zhongwater123/A-NAS/issues/864)），`internal/music` 的 `TestRealFFmpegDecodesThroughTheWorker`，`internal/photos` 的 `TestRealMotionPhotoCodecs`、`TestRealVideoCodecs`。样本都由测试自己生成。

普通 Go 测试按本机可用的工具运行。CI 的 `Project checks` 为软件包检查按需安装 FFmpeg，缺少 libheif 工具时相关用例仍会跳过。Debian 13 的编解码测试设置 `ANAS_CODECS_REQUIRED=1`，缺工具或生成不了样本会使作业失败（[`codectest`](../../internal/codectest/codectest.go)，[#425](https://github.com/zhongwater123/A-NAS/issues/425)）。

CI 的系统测试作业用 [`scripts/codec-test.sh`](../../scripts/codec-test.sh) 运行它们：在作业中编译这三个包的测试程序，以普通用户在系统测试的 Debian 13 镜像中运行（编解码器与设备上的相同），并核对 12 个测试都出现在输出里且通过。本地有 Docker 与这个镜像时：

```bash
scripts/build-system-test-image.sh && make codec-test
```

## 应用中心的真实 Docker 测试

`internal/appstore/engine` 中带 `dockerintegration` 构建标签的 5 个测试用真实的 Docker 与 Compose 运行：按计划启动的服务与契约表（`enginetest`）一致，安装、安装回滚与卸载之后留下什么，日志上限，以及真实的 Docker 怎样措辞 `pull.go` 要读的拉取失败。不带这个标签时它们不被编译，`make test` 与竞态测试都碰不到。

CI 的系统测试作业用 [`scripts/app-docker-test.sh`](../../scripts/app-docker-test.sh) 运行它们：比较带与不带标签时的测试列表，得到只由标签加入的测试，再要求其中每一个都出现在输出里并通过。缺环境变量时这些测试自己跳过，`-run` 选不到测试时也以 0 退出，所以只看退出码不够。用的镜像是系统测试的 Debian 13 镜像（有 shell、`setfacl` 与 Python 3）；runner 的 Docker 与 Compose 不是 release 固定的版本（[`packages.json`](../../deploy/upstream/packages.json)），固定的版本由系统测试安装。本地有 Docker 与这个镜像时：

```bash
scripts/build-system-test-image.sh && make app-docker-test
```

这些测试只创建并删除以测试命名的镜像、容器、网络与卷，不做全局清理；拉取测试的镜像仓库监听 `127.0.0.1`，所以 Docker 守护进程要在本机。

2026-11-30 接入 CI 之前，没有任何检查运行它们，其中一个已经过时：10-28 卸载改为“镜像另有标签时保留镜像并完成卸载”（[应用中心规格](../specs/app-center.md)），测试仍期望卸载失败；它还直接读 `/var/lib/docker` 下的日志文件，不是 root 时一个也读不到。没有检查运行的测试会这样悄悄过时，见[默认不运行的测试](#默认不运行的测试)。

## 默认不运行的测试

下面的测试在 `make test` 或 `make ai-test` 中被跳过或不被编译。前一张表的在 CI 的其他步骤运行，后一张表的没有任何检查运行，只能按右栏手动运行。新加一个默认跳过的测试时登记在这里；能放进 CI 的步骤，就让那一步在它没有运行时失败。手动运行后，把日期与提交写进后一张表的“最近一次运行”，看得出哪些已经很久没跑。

在 CI 的其他步骤运行：

| 测试 | 默认为什么不运行 | 在哪里运行 |
|---|---|---|
| `internal/hostops/linux` 的 root 集成测试 | 构建标签 `rootintegration` | 系统测试作业，[`root-integration-test.sh`](../../scripts/root-integration-test.sh) |
| `internal/sharefiles` 的 `TestBtrfsCaptureAtomicAndPublishedCopyIndependent`、`TestShareACLMatrix` | 要 root 与 Btrfs | 同上，[`btrfs.sh`](../../internal/sharefiles/testdata/btrfs.sh) 要求它们出现并通过 |
| [真实编解码器的 12 个测试](#真实编解码器的测试) | 缺 FFmpeg 或 libheif 时跳过 | 系统测试作业，[`codec-test.sh`](../../scripts/codec-test.sh) 要求它们出现并通过 |
| `internal/appstore/engine` 的 5 个真实 Docker 测试 | 构建标签 `dockerintegration` | 系统测试作业，[`app-docker-test.sh`](../../scripts/app-docker-test.sh) 要求它们出现并通过 |
| `ai/tests` 中伙伴与桌面 MCP 服务器的 `SdkPathTests`、剪辑 MCP 服务器的 `SdkRoundTests`、`test_videocut_plan_server`、`test_videocut_pictures` 中按画面选片的一轮与模型调用、`test_worker.ScorerBundleTest` | 缺 MCP SDK、openai 或 pydantic | `make ai-sdk-test`，缺 SDK 即失败 |
| `internal/httpapi` 的 `TestTheProductServiceKeepsToTheContractForWhatAToolAsks` | 没有 `ANAS_CONTRACT_TOOL` 时跳过：直接 `go test`，以及 `make race-test` | `make test` 安装 Schemathesis 并设置它；工具装不上、或没有问到该问的操作即失败，见[服务端的契约测试](api-contract.md#服务端的契约测试) |
| `cmd/anas-api` 的 `TestTheProgramDeletesDueAccountsAndTakesScheduledSnapshots` | 没有构建 Web UI 时跳过：直接 `go test`，以及 `make race-test` | `make test` 先构建 Web UI；没有它时 `internal/webui` 的测试同时失败 |
| `deploy/network/test_phone_hotspot.py` 的 2 个网络测试 | 要隔离的 root 网络 | 系统测试（[`system-test.sh`](../../scripts/system-test.sh)） |

没有检查运行：

| 测试 | 开关 | 怎样运行 | 最近一次运行 |
|---|---|---|---|
| `internal/hoststate/linux` 的 `TestReaderReadsLocalLinuxHost` | `ANAS_LINUX_INTEGRATION=1` | [核对 Linux 宿主状态适配器](../runbooks/verify-linux-host-state-adapter.md) | 日期没有记下 |
| `internal/photos` 的 `TestScaleBaseline`、`TestScaleThumbnailCost` | `ANAS_PHOTO_SCALE=1` | 见 [Root 集成测试](#root-集成测试)末尾的规模基线 | 2026-10-08 |
| `internal/files` 的 `TestReconcileAtScale` | `ANAS_SCALE_ENTRIES` | [调查](../investigations/2026-10-21-whole-space-reconcile-scale.md) | 日期没有记下，结果在调查里 |
| `ai/tests` 的真实模型测试（`test_model`、`test_detector_model`、`test_scorer_model`，共 15 个） | `ANAS_AI_MODEL`、`ANAS_AI_DETECTOR`、`ANAS_AI_SCORER` | [AI 开发与评估](ai-development.md) | 日期没有记下 |
| `ai/tests/test_montage_music_worker.py` 中要 librosa 的 1 个 | 配乐运行环境里才有 librosa | 用配乐运行环境的 Python 运行这个文件 | 日期没有记下 |
| `ai/tests/test_memories_types.py` 中与 SciPy、scikit-learn 对照的 1 个 | 只有评估镜像里装了这两个库 | 在[评估镜像](ai-development.md) `anas-ai-dev:trixie` 中运行 `python -m unittest tests.test_memories_types` | 2026-12-28，`01981d7b0`，通过 |
| `ai/tests/test_memories_signals.py` 中要 OpenCC 的 1 个 | 开发环境与镜像都没有装 OpenCC | 在临时虚拟环境里装上 OpenCC 与 NumPy，再运行这个文件 | 没有记录 |

这两张表是 2026-11-30 在共享开发服务器上按下面的命令核对的（装有 FFmpeg、NumPy 与 Pillow，没有 libheif），2026-12-28 补上了相册回忆的两个；Web 测试没有跳过的用例：

```bash
go test -count=1 -json ./... | jq -r 'select(.Action == "skip" and .Test) | "\(.Package) \(.Test)"' | sort -u
(cd ai && python3 -m unittest discover -s tests -t . -v 2>&1 | grep skipped)
git grep -n '^//go:build' -- '*_test.go'
```

## 反向对照

补测试的 PR 要证明测试守得住：去掉修复，或让被守的检查不生效，测试必须失败。

- 对照脚本先确认文件真的改了，没改就报错。`sed` 没有匹配到任何一行时，测试照样通过，却什么也没证明。
- 同一份副本里再跑一次没改动的代码，它必须通过。少拷了目录也会让测试失败，看起来像是抓到了改动。
- 改了并发代码或后台任务的测试，合并前重复跑：`go test -race -count=<次数> -run <名称> ./internal/<包>`。

## 用真实 agent 验收

改了给 agent 用的 MCP 工具、服务说明或连接提示词，除了自动测试，再用真实客户端走一遍，把经过写进 PR：

- 在仓库之外的空文件夹里开会话。在仓库里开，它会读到 AGENTS.md 与规格，等于先告诉它答案。
- 依赖客户端界面的入口（菜单、面板、命令），先在真实客户端里看到，再写进规格的验收。例如 Claude 桌面版输入 `/` 时不列出 MCP 提示词（[#782](https://github.com/zhongwater123/A-NAS/pull/782)）。
- 单独运行的 `claude.exe` 没有登录，要从桌面版开会话；测试文件夹先在界面上信任。
- 测完删掉为它加进用户级配置的 MCP 服务。

## 测试素材

测试用的大文件与模型（[拉取模型](ai-development.md#拉取模型)）放在同一个私有仓库 [zhongwater123/A-NAS-assets](https://github.com/zhongwater123/A-NAS-assets) 中，每套素材一个 Release，附 `SHA256SUMS`。仓库开启了不可变 Release，补充素材就发新的 Release。读取需要仓库所有者把账号加为协作者。

| Release | 内容 |
|---|---|
| [`videos-dji-v1`](https://github.com/zhongwater123/A-NAS-assets/releases/tag/videos-dji-v1) | DJI 相机存储卡中的全部 MP4：582 个，91.4 GiB，2026 年 5、8、10 月拍摄。不含 `.LRF` 低清预览与照片 |

拉取全部，或用 `-p` 只拉一部分（连同 `SHA256SUMS`）：

```bash
gh release download videos-dji-v1 --repo zhongwater123/A-NAS-assets --dir DIR --skip-existing
gh release download videos-dji-v1 --repo zhongwater123/A-NAS-assets --dir DIR --skip-existing -p 'DJI_202608*' -p SHA256SUMS
```

2 GiB 以上的文件超过 GitHub 单个附件的上限，按 1 GiB 切成 `<文件名>.part-NN`，目前只有 `DJI_20261004133059_0885_D.MP4`。在 DIR 中拼回后核对（macOS 用 `shasum -a 256 -c`）：

```bash
cat DJI_20261004133059_0885_D.MP4.part-* > DJI_20261004133059_0885_D.MP4 && rm DJI_20261004133059_0885_D.MP4.part-*
sha256sum -c --ignore-missing SHA256SUMS
```

gh 下载时直接写入最终文件名，中断后 `--skip-existing` 会保留不完整的文件，核对失败的删掉后重跑。2026-11-04 实测下载约 1.7 MB/s，全部拉取约需 16 小时。

### 一次性测试账号

文件服务与 HTTP 路由测试需要账号或会话作为前置条件时，用包内测试文件的 `fixturePasswordCost`。仍由真实账号服务创建账号、散列密码并签发会话，只降低一次性测试账号的计算开销。[登录与空间可见性](../../internal/httpapi/product_test.go)和[重置后改密](../../internal/httpapi/viewing_test.go)仍覆盖默认参数。登录限速用例单独指定较低的成本。不要修改生产默认值或以伪造会话代替授权检查。

## Web 桌面

完整检查在依赖锁变化时执行 `npm ci`，随后运行类型检查、[静态检查](#静态检查)、React 测试和 Vite 构建：

```bash
make check
```

日常迭代先运行受影响的现有目标，例如 `go test ./internal/storage`、`make web-test` 或 `make ops-check`；RC 提交只运行一次完整 `make check`。版本由提交与它的 release 标签得出（[`scripts/release-version.sh`](../../scripts/release-version.sh)，ADR 0034），不再手写 `VERSION=`。未提交的改动仍可以跑完整检查。指定 `CHECK_STEPS` 子集或用 `-i` 忽略错误时不出具发布凭证。只有检查前后工作区都干净、HEAD 是同一提交，且构建使用的版本与检查结束时从 Git 读出的版本相同，检查通过后才会把提交、产品版本和两个二进制哈希写入可丢弃的 `build/.validated-build`。同一检出同时只允许一个系统测试。系统测试在打包脚本的目录共享锁内复制产品包，从这份副本读取版本、建源并计算摘要。测试通过后重新加锁，只有当前包名和摘要仍与副本一致才把摘要写入 `build/.system-tested`；`make release` 只发布两者都对得上的软件包，`deploy-dev.ps1` 在对得上时不重跑门禁（[部署 A-NAS 软件包](../runbooks/deploy-a-nas-packages.md)）。普通发布按生成顺序核对检查凭证的四行记录，提交、版本和两个二进制摘要都必须唯一且与当前制品相符，且本次选中的每个产品包在 `build/.system-tested` 中各有一条可校验的记录。这样不会用“跳过测试”换速度，也不会为同一制品重复执行全量测试。

完整检查中的 `make vuln-check` 用 `go.mod` 的 `tool` 指令固定的 govulncheck 扫描代码可达的已知漏洞，需要能访问 `vuln.go.dev`。它报告可达漏洞时检查失败：升级对应模块，或一起修改 `.go-version` 与 `go.mod` 的 `toolchain` 行来升级 Go。CI 每周一还在 `main` 上单独运行一次（`.github/workflows/vuln.yml`，也可手动触发），这样没有人推送时，新公布的漏洞也会报出；修改这个工作流的 PR 也会运行它，其他 PR 不运行，所以它不能设为必需检查。

只开发界面时，先在 `127.0.0.1:8080` 上启动 `ANAS_HOSTSTATE_MODE=fake` 的产品服务（见 [README](../../README.md)），再：

```bash
cd web
npm ci
npm run dev
```

生成资源位于被 Git 忽略的 `internal/webui/dist/`，随后由 Go `embed` 写入产品二进制；NAS 不需要 Node.js。

## 静态检查

`make check` 包含以下目标，也可单独运行：

| 目标 | 检查 |
|---|---|
| `make api-check` | 检查接口契约（`redocly lint`），再由它重新生成打包文档、Web 类型与响应校验，与已提交的不一致即失败，见[接口契约](api-contract.md#接口契约) |
| `make contract-lists` | 接口契约的两份清单（没有经检查的成功响应的操作、已知不符合契约的响应）只减不增：比改动的基线多出一行即失败，见[服务端的契约测试](api-contract.md#服务端的契约测试) |
| `make web-lint` | `web/` 中的 `npm run lint`：Oxlint（含 jsx-a11y）与 eslint-plugin-react-hooks（含 React Compiler 的规则），再由 Biome 检查格式与导入顺序；规则列在 `web/.oxlintrc.json`，所有文件都须通过 |
| `make go-lint` | golangci-lint，版本由 `tools/golangci-lint/go.mod` 固定，首次运行经 `go tool` 从 `proxy.golang.org` 构建；规则与理由见 `.golangci.yml` |
| `make ai-lint` | Ruff 检查 `ai/`，规则与理由见 `ai/ruff.toml`；`ai/requirements-dev.txt` 按哈希固定版本，`PATH` 上的 `ruff` 版本不同即失败。Ruff 在 WSL 中不检查可执行位（EXE001/EXE002），这两条只在 CI 报出：Python 文件在 Git 中是 0644，不写 shebang |
| `make docs-check` | [`tools/doccheck`](../../tools/doccheck/main.go) 按[文档的写入规则](../README.md#写入规则)核对状态与索引；再由 lychee 离线检查每个受 Git 跟踪的 `*.md` 中的链接：目标文件存在，指向 Markdown 的锚点对应真实的标题。lychee 的版本由 Makefile 的 `LYCHEE_VERSION` 固定（不同版本生成标题锚点的规则不同），CI 按哈希安装同一版本 |
| `make ops-check` | 运行 `deploy/docker`、`deploy/network` 与 `scripts` 下的 Python 测试（后者是 [CI 的范围判定](#ci)）；对每个受 Git 跟踪的 `*.sh` 运行 ShellCheck（`.shellcheckrc`）与 `bash -n`；用 actionlint 校验 `.github/workflows`，其中 `run:` 脚本也经 ShellCheck，版本由 `tools/actionlint/go.mod` 固定，首次运行经 `go tool` 构建；zizmor 检查工作流与 Dependabot 配置的安全问题（见[安全扫描](#安全扫描)）；由 `tools/depcheck` 确认 Dependabot 不把 0.x 的 Web 包放进分组，再核对单元与安装器的约定；ShellCheck 的版本由 Makefile 的 `SHELLCHECK_VERSION` 固定（不同版本判断不同），CI 按哈希安装同一版本 |
| `make vendor-check` | [`scripts/check-dsh-pet-vendor.sh`](../../scripts/check-dsh-pet-vendor.sh) 离线核对复制进来的 dsh-pet：清单的池等于 `install-media-pool.sh` 固定的池与 README 记录的池，README 列出的补丁与补丁目录一致，每个复制文件的文件头写着固定的提交，目录里的文件正是 `dsh-pet/files.sha256` 列出的、内容与复制脚本写下的一致（手工改过任何一个文件都通不过）。给 `DSH_PET=<检出>`（可再给 `DSH_PET_MOV_ZIP=<zip>`）时在临时目录重新引入、要求没有差异，并确认改过的检出被拒绝；重新引入要装有 json5 的 Python，开发机 B 上给 `VENDOR_PYTHON=~/.local/opt/ai-tools/bin/python`。CI 没有检出与 zip，只运行离线部分并打印 SKIP，完整检查是提里程碑或升级前的本地步骤，见[虚拟伙伴](../specs/virtual-companion.md#验收证据) |

`make check` 另运行 `make ai-sdk-test`：在 `build/companion-mcp-sdk` 里按 [`ai/assistant/companion-mcp-sdk.txt`](../../ai/assistant/companion-mcp-sdk.txt) 带哈希装 Hermes 锁定的 MCP SDK 与 openai（首次运行从 PyPI 下载），在真实 SDK 下运行伙伴、桌面、剪辑与规划评测的 MCP 服务器测试，以及规划发起方直接问模型的测试；缺 SDK 即失败，不跳过。只在有 SDK 时才运行的测试要写进这个目标，否则 `make check` 中没有地方运行它。它用 `python3 -m venv` 建环境并在其中运行 pip，需要 Python 带 `ensurepip`：Debian 与 Ubuntu 上是 `python3-venv` 软件包，[`scripts/check-dev-env.sh`](../../scripts/check-dev-env.sh) 会检查。

lychee 从发布页下载，核对 SHA-256（与 CI 中的一致）后放进 `PATH`：

```bash
curl -fsSL -o /tmp/lychee.tar.gz https://github.com/lycheeverse/lychee/releases/download/lychee-v0.24.2/lychee-x86_64-unknown-linux-gnu.tar.gz
echo "1f4e0ef7f6554a6ed33dd7ac144fb2e1bbed98598e7af973042fc5cd43951c9a  /tmp/lychee.tar.gz" | sha256sum -c -
tar -xzf /tmp/lychee.tar.gz -C /tmp
install /tmp/lychee-x86_64-unknown-linux-gnu/lychee ~/.local/opt/bin/lychee
```

开发机 C（macOS，Apple 芯片）改用同一发布中的 `lychee-aarch64-apple-darwin.tar.gz`，SHA-256 为 `c9d3740ea2d891854d37116c9fba840f37b6e7c89d330e7db84ac333631c4977`（用 `shasum -a 256` 核对），解出的目录是 `lychee-aarch64-apple-darwin/`。Homebrew 的 lychee 跟随最新版，版本不同时 `docs-check` 会拒绝。它的 Colima 虚拟机用 `lychee-aarch64-unknown-linux-gnu.tar.gz`，SHA-256 为 `91a7bd65685da41b90ccb9bc867a3d649a7818042dae04ff405e55a25bddee4c`，装到 `~/.local/opt/lychee/lychee`，由虚拟机的 `~/.anas-env` 加入 `PATH`。

Ruff、pip-audit、zizmor 与 uv 不随 npm 或 Go 安装，[`ai/requirements-dev.txt`](../../ai/requirements-dev.txt) 按哈希固定它们。有 `ensurepip` 的机器装进独立的 venv，再把其 `bin` 加入 `PATH`：

```bash
python3 -m venv ~/.local/opt/ai-tools
~/.local/opt/ai-tools/bin/pip install --require-hashes --only-binary=:all: -r ai/requirements-dev.txt
```

开发机 B 在 2026-11-18 装上 `python3-venv` 之前没有 `ensurepip`，它的 `~/.local/opt/ai-tools` 是用 uv 建的；装不了系统包的机器照此办理：先从 uv 的 GitHub 发布页下载锁文件固定版本的 `uv-x86_64-unknown-linux-gnu.tar.gz`，按同页的 `.sha256` 核对后装进 `~/.local/opt/bin`，再用 `uv venv ~/.local/opt/ai-tools` 建环境，`uv pip install --python ~/.local/opt/ai-tools/bin/python --require-hashes -r ai/requirements-dev.txt` 安装。

`make race-test` 以竞态检测器、每次 4 个包运行 `internal/webui` 以外的全部 Go 测试，需要 gcc，不需要 Node.js；CI 另开作业运行，修改并发代码时本地也运行。测试注入的时钟与 ID 生成器也会被后台 goroutine 调用，要像 `time.Now` 一样可以并发调用：时钟用 `internal/clocktest`，不要在闭包里改写捕获的变量，否则这个作业会偶发失败。测试启动的后台操作也要在测试返回前等它结束：之后才写进 `t.TempDir()` 的 goroutine 会让清理报 `directory not empty`（[调查](../investigations/2026-11-04-volume-test-writes-after-cleanup.md)）。存储或服务自己启动的后台工作，由它的 `Close` 停下并等它结束（如 [`internal/scoring/store.go`](../../internal/scoring/store.go) 的 `Close`），不在测试里补等待。

编辑钩子用 Python 3 标准库读取事件（Windows 可用 WSL 中的 Python），按编辑时的工作目录解析路径。只有未指定文件的事件才回退到 Git 变更清单。纯删除、解析失败或没有可格式化文件时跳过，避免改动其他未提交文件。排查时在 Linux 或 WSL 运行 `python3 -m unittest discover -s scripts -p test_format_changed.py`，手动 `make fmt` 不需要解析钩子事件。

Web 代码由 Biome 格式化并排列导入（`web/biome.json`：先 Node 与 npm 包，空一行，再相对路径）：提交前运行 `make fmt`，它只格式化改动的 Go 与 Web 文件，Claude Code 与 Codex 的钩子在每次编辑后也运行它（[编码工具](../../AGENTS.md#编码工具)）；整个 `web/` 仍可用 `cd web && npm run format`。2026-10-22 对全部 Web 代码的一次格式化提交列在 `.git-blame-ignore-revs`，GitHub 的 blame 跳过它，本地运行 `git config blame.ignoreRevsFile .git-blame-ignore-revs`。在它之前分出的分支先合并它的父提交，在分支上运行 `npm run format` 并提交，再合并 `main`，这样只剩真正的冲突。

各作业的 Go 版本取自 `.go-version`，Node.js 版本取自 `.nvmrc`；`package.json` 的 `engines` 只是允许的范围。竞态作业不装 Node.js：`make race-test` 不跑只服务前端构建产物的 `internal/webui`，它由 `make check` 覆盖。系统测试的 Debian 13 镜像按构建脚本、`a-nas-host` 与 `a-nas-docker-policy` 的包定义、`deploy/upstream/packages.json` 的哈希及所在的周缓存，这些文件改了或过了一周才重新组装。镜像只由 `main` 保存：改了这些文件的 PR 每次运行都重新组装，它自己的一份（约 390 MB）别的 PR 用不上。

Go 的模块与构建缓存三个作业各有一份，键里带日期：`main` 上每天第一次运行在作业结束时保存，其余运行（包括所有 PR）只恢复最新的一份、不保存，所以 PR 不留下自己的缓存。缓存只省编译，测试结果从不取自缓存（`-count=1`，见[运行入口](#运行入口)）。此前用的是 `setup-go` 自带的缓存，它的键只有 `go.sum` 的哈希：`go.sum` 上次变化时存一次，之后一天比一天旧；竞态与系统测试两个作业还共用一把键，而它们的编译方式不同（`-race`、`-trimpath`），系统测试作业每次都从头编译。

测得的耗时是整个作业的秒数，每个测试都运行。“实验”是 2026-11-30 在一个实验 PR 上各跑一次，改动在一个被别的包引用的包里；“合并后”是 2026-12-01 恢复到当天缓存的 9 次运行（`main` 4 次、PR 5 次；系统测试 8 次）：

| 作业 | 旧缓存（实验，1 次） | 新缓存，已保存（实验，1 次） | 新缓存，已保存（合并后：范围，中位数） | 没有可恢复的（实验 1 次，`main` 上第一次） |
|---|---|---|---|---|
| 系统测试 | 637 | 474 | 464–517，495 | 620，641 |
| 项目检查 | 436 | 330 | 272–410，350 | 723，425 |
| 竞态测试 | 296 | 241 | 209–334，294 | 372，303 |

同一个作业各次运行能差 100 多秒，只跑一次的几栏只说明方向，实验的“已保存”一栏偏乐观。按合并后的运行：系统测试快两分多钟，项目检查快一分多钟，竞态测试看不出差别，`main` 上没有缓存的那一次（303 秒）也落在它的范围里。旧缓存只有实验那一次可比，更早的运行里测试结果取自缓存。系统测试一行的合并后数字扣掉了后来加进这个作业的[真实 Docker 测试](#应用中心的真实-docker-测试)（64–87 秒），含它是 531–588 秒。

三份缓存合计约 1.6 GB（项目检查的一份含 golangci-lint 自己的缓存）。仓库的缓存上限是 10 GB，超出时 GitHub 先删最久没用的，旧日期的缓存就这样退出。换 Go 版本后的第一次运行没有可恢复的缓存，是最右一栏。

其余缓存：系统测试镜像约 0.3–0.4 GB；Qdrant、llama.cpp 与上游包按固定版本的文件各存一份，共约 0.2 GB；`security.yml` 的 Gitleaks 构建约 0.3 GB；CodeQL 默认设置自己的约 1 GB。npm 不缓存：没有缓存时 `web/` 的 `npm ci` 用 6–9 秒，有缓存时 6 秒，而每个改了 lockfile 的 PR 都会另存一份 106 MB。每周的 `fuzz.yml` 与 `vuln.yml` 不用 Go 缓存：只有它们自己读，一周没人读的缓存会被删掉。PR 只在改了 Qdrant、llama.cpp、上游包或 Gitleaks 的固定版本时留下自己的缓存。2026-12-02 改成这样之前，缓存共 10.6 GB，其中约 5.0 GB 是 PR 各自的 npm 缓存与系统测试镜像，以及只有每周任务还在读的两份旧 Go 缓存。

另有两个每周定时、不在规则集中的工作流：`vuln.yml` 运行 `make vuln-check`，报告此后新发布的公告；`fuzz.yml` 从代码中找出全部 `func Fuzz…`，每个目标跑 5 分钟，失败时上传触发失败的输入，把它放进该包的 `testdata/fuzz/<目标>/` 就成为回归用例。

## AI Worker 的无模型测试

`make ai-test` 包含协议分帧、文件描述符所有权和真实进程启动测试（[#427](https://github.com/zhongwater123/A-NAS/issues/427)）。协议测试通过真实 `socketpair` 传递描述符，并限制单次读取长度，确保头部与正文重组都会执行多轮。测试覆盖恰为 1 MiB 的帧、超长帧、截断、非法 JSON 和非对象请求。描述符数量超过接收上限时，请求被拒绝，接收端已取得的描述符关闭，发送端仍持有原描述符。成功时，接收端能读取随帧传来的文件。

几何测试用已知旋转、缩放、平移和镜像点集检查人脸对齐，验证 float32 输入的双精度计算，用精确像素区域检查横向与纵向图片中动物裁剪的边界和留白；只依赖 CI 已安装的 NumPy，不加载模型。启动测试以 `python3 -m anas_ai.worker --fake --socket ...` 启动独立进程，检查 `info`，再通过 `release all` 退出。请求辅助函数有读取超时，响应提前结束时立即失败；无响应、截断头部与正文也有回归测试。

单独复现：

```bash
cd ai
python3 -m unittest tests.test_protocol tests.test_provider_geometry tests.test_worker_startup -v
```

## Root 集成测试

账号、ACL 与 Samba 行为需要真实 root 工具验证。`internal/hostops/linux/root_integration_test.go` 使用 `rootintegration` 构建标签，只在 root 且 `ANAS_ROOT_INTEGRATION=1` 时运行，并会创建账号、组和 Samba 配置。只在可丢弃的特权 Debian 容器中运行，绝不在开发机或实验 NAS 上直接执行。

CI 的系统测试作业用 [`scripts/root-integration-test.sh`](../../scripts/root-integration-test.sh) 运行它们（[#190](https://github.com/zhongwater123/A-NAS/issues/190)）：在作业中编译测试程序，以 root 在系统测试的 Debian 13 镜像中运行，镜像不需要 Go；同一脚本还运行分享的 Btrfs 捕获与 ACL 矩阵（`internal/sharefiles/testdata/btrfs.sh`）。两组测试创建同样的账号，所以各用一个容器。本地有 Docker 与这个镜像时同样运行：

```bash
scripts/build-system-test-image.sh && scripts/root-integration-test.sh
```

也可以在装有 Go 与 gcc 的容器中直接运行：

```bash
docker run --rm --privileged -e ANAS_ROOT_INTEGRATION=1 -e CGO_ENABLED=1 \
  -v "$PWD:/src" -w /src <装有 Go、gcc、acl、btrfs-progs、samba、smbclient 的 Debian 镜像> \
  make root-integration-test
```

权限矩阵会挂载 loop 设备上的 Btrfs，因此需要 `--privileged`。bookworm 镜像还需 `samba-vfs-modules`（trixie 的 `samba` 已自带 `recycle.so`）。

相册服务的端到端冒烟在同一类容器中进行：

- 运行真实 Host Agent（root）、以 `a-nas-photos` 运行的相册服务和以 `a-nas` 运行的产品服务。
- 经产品服务完成启用管理员、上传、缩略图和原图读取。
- 检查存储区与套接字的属主、权限和隔离。
- 注入数据卷故障：把卷建在 device-mapper 设备上，换成 `error` 目标使 Btrfs 转为只读，再懒卸载与重新挂载，并在上传中途强制终止相册服务，确认相册暂停服务、不写系统盘并在卷恢复后自行重新打开。

真实模型测试、运行环境构建和数据集评估见[AI 开发与评估](ai-development.md)。AI 助手的行为回归（换模型、升级 Hermes、改技能说明之后）见[评分场景](assistant-scenarios.md)。

相册的规模基线（4 名成员、20,000 张，约 5 分钟）与 12 MP 缩略图计时默认跳过，在同一 cgo 容器中加 `-e ANAS_PHOTO_SCALE=1` 运行 `go test -count=1 -timeout 60m -run 'TestScale' -v ./internal/photos/`；结果的解读见[相册技术设计](../architecture/photo-library.md)切片 7。

device-mapper 与 loop 设备属于宿主内核而不是容器，脚本退出时会停止服务并删除自己的 `anas-smoke-<容器名>` 设备。若脚本被强行中断，用 `ls /dev/mapper` 检查残留，再在特权容器中执行 `dmsetup remove <名称>`。容器缺少 `curl` 或 `dmsetup` 时脚本会临时安装：

```bash
docker run --rm --privileged -e CGO_ENABLED=1 \
  -v "$PWD:/src" <同上镜像> bash /src/scripts/smoke-photo-service.sh
```

## 跨进程契约

`make api` 生成的类型与响应校验只覆盖浏览器与产品服务之间（[接口契约](api-contract.md#接口契约)）。服务之间、Go 与 Python 之间、服务与 Hermes 之间没有生成的类型，两边各写各的测试，就会各自通过而接不上：2026-11-19 剪辑中心生成 26 个字母的轮次编号，回合脚本只认 24 个，两边的测试各用各的编号，都通过了（[调查](../investigations/2026-11-19-montage-job-stalls-on-the-experimental-nas.md)）。

- 这类接缝的样例（请求、回答、编号与 token 的格式）只放一处，两边的测试都读它；或者一边的测试从另一边的实现读出格式，例如 [`planner_ids_test.go`](../../internal/videocut/app/planner_ids_test.go) 从规划发起方读出它认的编号，用剪辑中心真实生成的编号核对。
- 能生成就生成：接缝两边有一边能导出 JSON Schema 时，另一边按它校验，不再手写一份。
- 剪辑中心已共用[没有待规划任务的回答](../../ai/tests/fixtures/videocut-no-work.json)。成功领取、简报、答案、填槽请求与选段还没有共用的样例（[规划会话的“测试”](../architecture/videocut-planning-session.md#测试)）；简报请求里只有 Venus 风格换成的 `ask` 与 `chronological` 有：[`venus-style-planning.json`](../../internal/videocut/domain/testdata/venus-style-planning.json)；按画面选片的一轮也有：[`picture-rounds.json`](../../internal/videocut/domain/testdata/picture-rounds.json)。
- 规划的模板清单 [`plan-templates.json`](../../internal/videocut/domain/testdata/plan-templates.json)：领取回答里的模板名（`template`）、它的模式（`mode`）、这个模式的简报请求比别的多带哪几项（`request`）、只有这个模式的数据带的字段（`data`，它的规则提到这些字段）。剪辑中心的测试核对 `templateOf` 与简报请求，规划发起方的测试核对它认的模板名与拼出的文字，计算 Worker 的测试核对它给的数据。加模式或改版本号时先改这份清单。
- 交答案前的确认 [`plan-round-confirm.json`](../../internal/videocut/domain/testdata/plan-round-confirm.json)：MCP 服务器问的话，和真实 Hermes 据此发给规划发起方的审批请求。MCP 服务器与规划发起方的测试都读它；`round.json` 的格式由 MCP 服务器的测试用规划发起方的 `hand_round` 真写一份来核对。升级 Hermes 时重录。
- 恢复类测试走到恢复后的下一次操作。比如[家庭恢复](../../internal/family/family_test.go)：用 Go 建库，运行真实 Python 导入工具，再用 Go 兑换恢复码，核对原宝宝 ID、家长权限和审计时间格式；另测恢复后的最后一位家长退出，仍需要新的恢复码。只看导入工具的退出码，不能证明这些行为。
- 升级前的备份与更新失败后的恢复写在两处：软件包的 `preinst` 复制，更新服务的脚本放回。[`restore_test.go`](../../internal/systemupdate/updater/restore_test.go) 把两份脚本按原样接着运行，只把路径换到临时目录，再比较每个数据库的内容。数据卷上的数据库清单从 `preinst` 读出，所以只在 `preinst` 里加一个数据库时，这个测试会失败。
- 对客户端承诺的准确边界，从客户端断言，不把正常波动时的容差带到边界。[SMB 系统测试](../../scripts/lib/system-test-storage.sh)在临时小卷低于保留线时用 `smbclient du` 断言可用空间恰为零。它证明客户端看到的数值，不证明服务端拒绝越线写入。

## 系统测试

[主脚本](../../scripts/system-test.sh)在同一个 Bash 进程中按顺序加载各场景。后面的场景会复用前面建立的账号和文件，所有检查共用失败计数。新增场景时直接用 `.` 加载脚本，避免放进条件判断导致 `set -e` 在场景内失效。

安装和重启后需要等待产品服务就绪时，使用 [wait_for_api](../../scripts/lib/system-test-health.sh)。探测耗尽时必须返回失败，避免最后一次 `sleep` 的成功状态掩盖故障。连续失败时脚本会报告所在阶段并退出，见[健康等待回归测试](../../scripts/test_system_test_health.py)。

root 集成测试与相册冒烟都由测试进程直接启动服务，覆盖不到正式 systemd unit 的沙箱。[ADR 0008 升级后 Web 文件无法使用](../investigations/2026-10-08-host-agent-loses-setuid-under-systemd.md)正是这类缺口。系统测试在以 systemd 为 PID 1 的 Debian 13 容器中，从签名软件源用 apt 安装 A-NAS 的软件包（[ADR 0034](../adr/0034-release-as-signed-debian-packages-and-update-devices-with-sysupdate.md)），再按用户检查：

- 软件包：先装上一 release、再升级到本 release，`a-nas-check` 通过，`dpkg --verify` 没有差异；软件源里被改过的包、签名之后被改过的索引，apt 都拒绝；本机设置从 `site.conf` 经 `a-nas-site` 生效；升级前系统盘、相册、共享与家庭的数据库被复制；升级带上本版本的 `a-nas-archive-keyring`，回滚不降级它；
- [模拟安装中断](../../scripts/lib/system-test-upgrade.sh)要等更新服务写入 `installing` 且 dpkg 正在解包。只按进程名中断可能打断安装前的只读检查。恢复后若再次提供安装，须核对所有包（含依赖）的状态和版本都没改变，且 `dpkg --audit` 成功、无输出，见[安装中断电或重启](../specs/system-update.md#安装中断电或重启)；
- 装好的单元经与 NAS 相同版本的 `systemd-analyze verify` 校验，警告也算失败。`make ops-check` 的 grep 只核对单元中的约定值，不做这项：校验要求单元启动的命令与依赖的单元都存在，开发机与 CI 的检查作业没有它们；
- Host Agent 保留 `CAP_SETUID`/`CAP_SETGID` 并通过启动自检；
- Web 文件的读写、下载、删除与恢复以登录用户 UID 落盘，成员与管理员互相不可见；
- SMB 与 Web 互相可见对方写入的文件，使用同一组 ACL、同一个回收站和同一个密码；普通成员分别从 Web 和 SMB 删除个人文件，在 Web 从原回收站条目恢复，再从 Web 与 SMB 读回并比对原始字节，同时确认已恢复的条目离开回收站；
- 禁用账号会断开它连着的 SMB 会话，之后产品服务启动时的身份同步照常成功。Host Agent 的沙箱让 Samba 命令在标准错误打印告警，root 集成测试碰不到这一点（[调查](../investigations/2026-10-26-smbstatus-warning-fails-identity-sync.md)）；
- smbd 等 SMB 接口有了 IPv4 地址才启动：在一个暂时没有地址的接口上，smbd 不启动、超时后再试，加上地址后启动（[调查](../investigations/2026-11-04-smbd-starts-before-dhcp-address.md)）；
- 产品服务账号与相册服务进不了任何空间，相册上传在专用身份下工作；
- Docker 与 Caddy 由 apt 从软件源装上，版本与 [`packages.json`](../../deploy/upstream/packages.json) 固定的相同；没有地址池时 Docker 不启动，有了按地址池分配网络，容器代理经它返回固定版本的 Docker 引擎；
- `anas-site.service` 配置的 Caddy 局域网入口能转发登录与上传，经入口的登录拿不到本机长期会话；
- 同一合成文件经 LAN tus 续传，每次 PATCH 都要返回 204 和正确的新偏移。续传后，以加密 SMB 读取、改名和等长改写，再由 LAN Web 重新查找路径并核对新版 SHA-256；产品服务重启后重查，旧名仍不存在。负对照分别验证未经改名和改写时，相应的新名称与哈希断言不会通过；
- 活动记录为经入口的登录记下客户端地址、为本机屏幕登录记下来源；Host Agent 在正式单元的沙箱中以 `journalctl` 读到产品服务与 systemd 关于白名单单元的日志，成员读不到系统日志，白名单外的单元被拒绝（[ADR 0020](../adr/0020-read-service-logs-through-the-host-agent.md)）；
- 重启 Host Agent 后以上行为保持；
- 屏保视频的独立通道（[ADR 0014](../adr/0014-keep-screensaver-videos-as-system-disk-media-outside-releases.md)）：暂存只上传缺少的视频并复用旧 release 暂存过的视频；安装后的池成为当前池，release 升级保留它；共有的视频只存一份；重复安装同一个池不产生变化；切回已安装的池不需要暂存区；视频哈希不符或池 ID 与清单不符时拒绝且不留改动；
- 本地 AI 随系统安装（[ADR 0016](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)）：套接字只对相册服务的组开放，搜索经套接字按需启动 Worker，Worker 以动态分配的身份运行；单元的 CPU 上限是本机逻辑核数减 2（`a-nas-generator` 生成的 drop-in），内存先回收后上限；上传的照片在 Worker 沙箱中得到向量与检测结果（相册服务的空闲期经 drop-in 缩短为 2 秒）；放在 Worker 自己单元中的探针打不开网络套接字、列不出数据卷，而同一探针在沙箱外可以；被改过的模型文件由 `dpkg --verify` 查出，重装它的内容包后复原；升级不动模型、检测器与运行环境，并启动新 release 的 Worker。CI 使用替身内容包：替身模型与检测器、只含 Debian Python 的运行环境与 Worker 的假 Provider；
- 照片文字识别（[实施方案](../architecture/photo-ocr.md)）：`a-nas` 链接 llama.cpp 内容包中的文件，只含清单列出的；llama-server 在 Worker 自己的单元中能运行；Worker 经套接字读出照片中的文字。替身下读文字用假 Provider，真实模型时由 llama-server 读出合成图片上的字。运行前需要 `scripts/fetch-llama.sh` 取得的压缩包；
- 向量索引（[ADR 0028](../adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md)）：
  - 套接字只属于相册服务的账号，产品服务的账号连不上；
  - 连接时拉起实例，实例与代理同在一个只有 `lo` 的网络命名空间，以每个实例自己的动态身份运行；
  - 相册服务的连接空闲后断开（经 drop-in 从一分钟缩短为 5 秒），代理 2 秒后退出，实例随之停止；
  - 损坏的集合让 Qdrant 启动时 panic：排队的连接经两次失败的启动（从日志计数）与清空存储后的第三次得到回答，套接字始终在监听；
  - 换了 Qdrant 二进制时存储被清空；
  - 放在实例单元中的探针看不到网络、读不到数据卷与产品状态；
  - 相册服务建好集合、同步照片；重启后的一次搜索读索引，后台核对与 Catalog 一致，没有回退到 Catalog。

  运行前需要 `scripts/fetch-qdrant.sh` 取得的压缩包。
- 第一次安装从模拟的安装器布局（`/opt/a-nas/current`、`/etc` 中的单元、链接与环境文件）接管：`site.conf` 由环境文件写成，安装器的单元、附加配置与环境文件移到 `/var/backups/a-nas/installer-layout`，`/etc` 中不留安装器开启的链接；
- 升级到多了一步数据库迁移的“下一 release”、回滚到本 release 与上一 release、再升级：回滚后数据库按新版本存下的反向步骤退回，文件与账号保留，`a-nas-check` 每次通过（含数据卷上的数据库重新打开）；数据库副本两处同名、各保留最近两份，数据卷上的留在数据卷，副本不含 `-shm`；放数据库副本的文件系统写满时，升级停在解包之前，本 release 的服务重新运行，不留下残缺的副本；
- 最后卸载数据卷，相册服务在自己的挂载命名空间中察觉并停止服务。容器的挂载默认是 private，脚本先改为与 Debian 主机一致的 shared，否则宿主机的卸载传不进服务的命名空间。

镜像准备、运行命令和结果读取统一见 [system-test](../../.agents/skills/system-test/SKILL.md)。以下流程按 Windows/WSL 的 Linux x86_64 环境验证；macOS/ARM64 的限制见[环境说明](environments/macos.md#运行检查)。

- 系统测试启动前核对镜像是不是为本检出的输入构建的（`scripts/check-system-test-env.sh`），规则见 [system-test](../../.agents/skills/system-test/SKILL.md)。构建中发现输入有变化时不发布新镜像，保留已有标签；请在输入稳定后重跑。
- 镜像用 debootstrap 从 `deb.debian.org` 组装，因此不依赖 Docker Hub；镜像内 systemd 版本与实验 NAS 一致。镜像中的产品依赖取自 `a-nas-host` 包定义的 `Depends`（[ADR 0031](../adr/0031-declare-host-dependencies-in-debian-packages.md)）与 Docker、Caddy 的软件包依赖的 Debian 包，另加助手沙箱的工具与只供测试用的工具；Docker 与 Caddy 本身不在镜像中，由测试从软件源安装。
- 系统测试按部署的顺序安装：外层脚本用 `make release` 的同一套脚本（aptly）做一个以临时测试密钥签名的软件源，含本 release、同样程序的“上一 release”与多一步迁移的“下一 release”（`go build -tags rollbacktest`），以及替身内容包与 `scripts/fetch-upstream-packages.sh` 取得的 Docker、Caddy 软件包；容器只读这个软件源，不联网。包列出了镜像中没有的依赖时，apt 安装失败。两个构建器若共用内容包缓存，每个包写完才就位，先就位的完整包会被复用；这不意味着能并行运行共用工作目录的整套系统测试。
- 容器没有真实磁盘，脚本在 `lsblk` 边界把 loop 卷呈现为 SATA 数据盘，并写入与存储初始化相同的卷记录；`lsblk` 之上的 Host Agent、存储状态和卷校验均为正式代码。
- CI 的 `System test (Debian 13, systemd)` 作业运行同一流程。同一作业还运行 `make release-key-test`：用一次性密钥走一遍存档密钥的生成、两台机器签名、吊销与增加子密钥，由镜像中的 apt 判断接受还是拒绝（[管理发布签名密钥](../runbooks/manage-release-key.md#验证)）。
- 每条检查在它保护的东西坏掉时都要失败（[#423](https://github.com/zhongwater123/A-NAS/issues/423)）：
  - 一条检查只查一个单元，因为 `systemctl is-active A B` 在任一单元运行时就成功；
  - 拒绝要看到拒绝本身：
    - 本地访问用 `denied` 或 `cannot_create`，先以 root 证明目标存在，再要求输出 `Permission denied`；
    - SMB 用 `smb_refused` 写明 `NT_STATUS_…`；
    - 终端要求握手返回 403；
    - 互联网入口要求连接在 TLS 完成前被关闭；
  - `fails` 只用于任何失败都算数的检查；
  - 沙箱探针在沙箱外运行时，要报出具体的发现；
  - 助手探针的 `expect_refused` 写明预期的错误；沙箱中看不到的目标用 `expect_hidden`，由系统测试在沙箱外确认存在。
- 部署前按 [system-test 的真实模型变体](../../.agents/skills/system-test/SKILL.md#变体)复测；模型准备见[AI 开发与评估](ai-development.md)。
- CI 没有 Hermes 的运行环境，AI 助手与剪辑规划在 CI 里只查沙箱与布局。这两项的改动合入后、交部署之前，设 `ANAS_SYSTEM_TEST_ASSISTANT_RUNTIME` 跑一次（[变体](../../.agents/skills/system-test/SKILL.md#变体)）：它让真实的 Hermes 走一遍对话，并让一部 Venus 成片从素材走到时间线（见[规划会话的测试](../architecture/videocut-planning-session.md#测试)）。

## CI

每个 PR 和每次推送到 `main` 都会触发 [CI 工作流](../../.github/workflows/ci.yml)。`main` 规则集按名称要求 `Project checks`、`Go tests with the race detector` 和 `System test (Debian 13, systemd)` 三项检查，改名时需同步规则集。工作流先运行 `Change scope`，再按事件与文件选择作业。

| 变更 | 实际运行 |
|---|---|
| 纯文档 PR | `Project checks` 运行 `make docs-check`。竞态测试、系统测试及两个架构的热点签名包测试按作业条件跳过，GitHub 接受跳过的必需作业。 |
| 其他 PR，或无法判断范围 | 完整 `make check`、Go 竞态测试、Debian 系统测试，以及 amd64 和 arm64 的热点签名包安装测试。 |
| 推送到 `main` | 每个合并提交均运行全量，便于定位哪个合并破坏了主线。 |

[范围判定脚本](../../scripts/ci-scope.sh)只把 `docs/` 下的 Markdown 与图片、根目录 Markdown 和 `.agents/skills/`、`.claude/skills/` 下的 Markdown 归为文档。`docs/` 下的其他文件算代码：ShellCheck、gofmt 这类检查取仓库里所有同类文件，脚本放在 `docs/` 下也会被读到。即使主题是文档，只要还改了 `tools/doccheck/`、工作流或其他路径，就走全量。保留工作流触发、在作业内判定范围，可让分支保护收到检查结果。另有独立的[密钥扫描](#安全扫描)，纯文档 PR 也会运行。

这个脚本的回答会关掉三项必需检查，所以每条规则在 [`scripts/test_ci_scope.py`](../../scripts/test_ci_scope.py) 中都有用例，`make ops-check` 运行它：每个用例在临时仓库里提交一次改动，再核对脚本的回答。改规则时同时加用例，并把脚本改错一次，确认用例会失败。

## 安全扫描

依赖与公告：Dependabot 按[配置文件](../../.github/dependabot.yml)每月更新 Go 模块（含 `tools/` 下各工具的模块）、`web/` 与接口工具的 npm 包、`ai/` 的 uv 锁和工作流引用的 Action，只取发布满 7 天的版本，安全更新不等。已知漏洞由上文的 `make vuln-check` 检查：govulncheck 查产品与 `tools/` 下各 Go 工具的模块，只报代码可达的漏洞；pip-audit 查 AI、配乐分析与网页搜索运行环境的 Python 锁；`npm audit --omit=dev` 查 Web 的运行依赖。Web 的开发依赖、`tools/` 下 npm 工具（`openapi`、`changelog`）的包和 `ai/requirements-dev.txt` 不在门禁中，有公告时只出现在 GitHub 的 Dependabot 告警中，同样先升级。配乐分析的锁 [`deploy/videocut-music/requirements.txt`](../../deploy/videocut-music/requirements.txt) 不在 Dependabot 的每月更新里，它的安全更新也会失败：Dependabot 找不到 PyTorch 自己索引上的 `+cpu` 版本。有公告时按[升级依赖](../architecture/videocut-music.md#升级依赖)手工重锁。助手运行环境按 Hermes 的锁安装（[`build-runtime.sh`](../../ai/assistant-spike/build-runtime.sh)），它和 [`companion-mcp-sdk.txt`](../../ai/assistant/companion-mcp-sdk.txt) 既不在门禁中，GitHub 的依赖图也看不到。`github.com/disintegration/imaging` 的告警 CVE-2023-36308 没有修复版本：交给 imaging 的图片都经 `imagerender.Decode` 解码，它拒绝像素超出调色板的图片，见[调查](../investigations/2026-11-17-imaging-panics-end-the-process.md)。仓库设置中另开着 GitHub 自带的密钥扫描与推送保护（2026-11-16 核对），它们只认服务商格式的密钥。

工作流：`make ops-check` 先用 actionlint 检查语法与表达式，再用 zizmor 检查工作流与 Dependabot 配置的安全问题，如模板注入、检出后保留凭据、更新没有冷却期。zizmor 的版本由 `ai/requirements-dev.txt` 按哈希固定，`PATH` 上的版本不同即失败，安装见[静态检查](#静态检查)。设了 `GH_TOKEN` 时它还做在线审计，如固定的 Action 提交是否属于该仓库、Action 是否有已知公告；CI 的 `Project checks` 传入作业的只读令牌，本地没有令牌时只做离线审计。检出都写 `persist-credentials: false`，否则 zizmor 报 `artipacked`。

凭据：`make secrets-check` 用 Gitleaks 扫描 `HEAD` 的全部历史，在 PR 上就是合并后 `main` 会有的提交，PR 中加了又删掉的值也算。凭据值完全脱敏，只显示位置与指纹；版本由 `tools/gitleaks/go.mod` 固定。它需要 `.git` 与完整历史，所以不在 `check-steps` 中：WSL 副本没有 `.git`，CI 的检查作业是浅检出（取完整历史会带上标签，改变 `scripts/release-version.sh` 给出的版本）。[Security 工作流](../../.github/workflows/security.yml)在每个 PR 与每次合入 `main` 时运行它；作业 `Secrets in Git history` 不在 `main` 的规则集中，要求它通过须在规则集中加上。本地在检出中运行，未提交的改动不在扫描范围内。

有命中时，真实凭据先撤销或轮换，再从代码中删除；删除当前文件中的值不会清除历史命中。核实无害的命中（测试数据、公开的模板默认值）按精确指纹写进 [`.gitleaksignore`](../../.gitleaksignore)，旁边写明依据，不排除整个目录，也不关闭规则。指纹只对应一个提交中的一行，同一个值在别处出现会重新报出。首批 10 条的核对见 [#483](https://github.com/zhongwater123/A-NAS/issues/483)。

## 关联

- [检查凭证生成测试](../../scripts/test_validation_manifest.py)、[发布前凭证核对](../../scripts/lib/release-validation-receipt.sh)、[系统测试包覆盖](../../scripts/test_system_test_receipt_coverage.py)
- [Makefile](../../Makefile)
- [CI 工作流](../../.github/workflows/ci.yml)、[范围判定脚本](../../scripts/ci-scope.sh)与[它的测试](../../scripts/test_ci_scope.py)
- [安全工作流](../../.github/workflows/security.yml)与 [Gitleaks 的放行清单](../../.gitleaksignore)
- [imaging 的 CVE-2023-36308 调查](../investigations/2026-11-17-imaging-panics-end-the-process.md)与[调色板检查的测试](../../internal/imagerender/imagerender_test.go)
- [应用中心的真实 Docker 测试](../../scripts/app-docker-test.sh)与[被它运行的测试](../../internal/appstore/engine/cleanup_docker_integration_test.go)
- [系统测试](../../scripts/system-test.sh)、[助手沙箱的系统测试](../../ai/assistant-spike/system-test.sh)与[沙箱探针](../../ai/assistant-spike/probe.sh)
- [相册冒烟](../../scripts/smoke-photo-service.sh)
- [AI 开发与评估](ai-development.md)
- [AI 助手的评分场景](assistant-scenarios.md)
- [协议测试](../../ai/tests/test_protocol.py)、[几何测试](../../ai/tests/test_provider_geometry.py)与[启动测试](../../ai/tests/test_worker_startup.py)

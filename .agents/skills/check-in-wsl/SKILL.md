---
name: check-in-wsl
description: 在 Windows 开发机的 WSL 中运行 A-NAS 的完整门禁（make check 的全部检查）。Go、Node 与 gcc 只装在 WSL 中，而在 /mnt 下的 Windows 盘上跑时 vitest worker 会超时，所以先把检出复制到 WSL 自己的 ext4 目录再运行。共享开发服务器连不上，或要在本机复现服务器上的失败时使用；平常用 check-on-shared-server。
---

# 在 WSL 的 ext4 副本中运行门禁

完整门禁默认在共享开发服务器上跑（[check-on-shared-server](../check-on-shared-server/SKILL.md)），本技能是服务器连不上时的备用。什么变更跑什么检查以 [AGENTS.md](../../../AGENTS.md#验证) 为准；工具链与两台开发机的差异见[Windows 与 WSL 环境](../../../docs/development/environments/windows.md)。

## 为什么用副本

- 开发机的 Go、Node、jq 与 ShellCheck 只在 WSL 中；开发机 B 由 `. ~/.anas-env` 加入 `PATH`。
- 在 `/mnt/<盘符>` 上运行时 vitest worker 启动超时，复制到 WSL 的 ext4 目录后正常。复制时排除 `.git`、`web/node_modules` 与顶层的 `build/`。
- 副本没有 `.git`，所以运行 `make -k check-steps`。它就是 `make check` 的全部检查，`-k` 让一步失败后其余各步照常运行。副本不会生成 `build/.validated-build`。部署前在有 Git 元数据的干净检出运行完整 `make check`。凭证生成条件见[测试与验证](../../../docs/development/testing.md)和[暂存注意事项](../../../docs/runbooks/provision-v1.0.1-experimental-storage.md#开发机暂存注意事项)。

## 一次只跑一个门禁

同一台开发机上，各会话的门禁排队运行，用 WSL 中的锁文件 `~/anas-check/.gate.lock`：

- 为什么：开发机 B 是低功耗笔记本处理器，WSL 最多约 7.7 GB 内存（[硬件](../../../docs/development/environments/windows.md#开发机-bda-nas)）。2026-11-09 三个会话的门禁同时跑时负载到 30 左右：Web 测试一轮要四十多分钟，用例因超时失败，WSL 一度无响应。排队跑，每个都更早结束。
- 脚本先锁定这个副本，再同步检出，然后等全局门禁锁。用同一个副本的另一轮门禁或 Fake 预览构建要等这一轮结束；不同副本仍可提前同步；同步完、开始等全局锁后，原检出的后续改动不会混进来。等待全局锁时打印当前持有者，`~/anas-check/.gate.holder` 记着它的副本名与开始时间。
- 持有锁的门禁限时 90 分钟，`pip-audit` 限时 10 分钟（它曾因 DNS 卡住 14 小时），一个卡住的门禁不会挡住后面的会话太久。进程结束，锁就释放，不用手动清理。
- [system-test](../system-test/SKILL.md) 沿用这段脚本，也在同一把锁下排队。单独跑的 `go test -race` 整包测试同样先取锁：把命令放在脚本里取锁那两行之后。
- 只跑一个 vitest 文件或一个 Go 包时，不用取锁。
- 一个门禁自己同时跑几个目标（[并行](../../../docs/development/testing.md#并行)）。下面的脚本给 `CHECK_JOBS=2`：WSL 默认只有主机一半的内存，2026-11-25 开发机 B 上同时跑 4 个目标时 WSL 已用内存峰值 7112 MiB（共 7670 MiB），一条平时 3 秒的 Web 用例超过了 20 秒；2 个时峰值 3839 MiB，全程约 4 分钟。

## 步骤

全程超过 10 分钟，用后台任务运行，不要在前台等。从 Claude Code 的 Bash（Windows 上是 Git Bash）在检出根目录执行。整段脚本经标准输入交给 WSL，这样不会经过 PowerShell，引号也不会丢：

```bash
MSYS_NO_PATHCONV=1 wsl.exe -e bash -s -- "$(cygpath -w "$PWD")" <<'EOF'
set -euo pipefail
if [ -f ~/.anas-env ]; then . ~/.anas-env; fi
src=$(wslpath -a "$1")
# Say what is missing before the wait for the locks, not after it.
bash "$src/scripts/check-node-runtime.sh"
python3 -c "import packaging.requirements"
python3 -c "import numpy, PIL" 2>/dev/null || echo "no NumPy or Pillow: the tests that need them will be skipped"
copies=~/anas-check locks=~/.anas-check-copy-locks
checkout=$(basename "$src")
dst="$copies/$checkout"
mkdir -p "$dst" "$locks"
# Keep this lock outside the tree rsync --delete updates.
exec 8>"$locks/$checkout"
if ! flock -n 8; then echo "waiting for checkout copy $dst"; flock 8; fi
rsync -a --delete --exclude .git --exclude web/node_modules --exclude /build "$src"/ "$dst"/
cd "$dst"
# One gate at a time on this machine; the lock goes with this process.
exec 9>~/anas-check/.gate.lock
if ! flock -n 9; then echo "waiting for the gate of $(cat ~/anas-check/.gate.holder 2>/dev/null)"; flock 9; fi
echo "$(basename "$dst") since $(date +%T)" > ~/anas-check/.gate.holder
# The vector index tests run the pinned Qdrant (docs/development/testing.md).
bash scripts/fetch-qdrant.sh >/dev/null
export ANAS_QDRANT_REQUIRED=1
if timeout 90m make -k check-steps CHECK_JOBS=2 PIP_AUDIT="timeout 600 pip-audit" > "$dst.log" 2>&1; then echo "PASS (log: $dst.log)"; else tail -n 80 "$dst.log"; echo "FAIL (log: $dst.log)"; exit 1; fi
EOF
```

- 副本和锁按检出目录名选取；副本锁的文件留在 `~/.anas-check-copy-locks`，不随同步删除。不同路径若目录同名，会复用一个副本并排队。再次运行时，rsync 只同步改动，`web/node_modules` 留在副本中；锁文件没变时 `make web-install` 不会重新安装。
- `--exclude /build` 只排除顶层的 `build/`（构建产物）。不带 `/` 会排除所有叫 `build` 的目录，连 `tools/openapi/node_modules/yargs-parser/build/` 也不复制，副本里 `openapi-typescript` 起不来，`api-check` 失败。
- 默认发行版不是开发用的发行版时，在 `wsl.exe` 后加 `-d <发行版>`。开发机 A 的发行版与账号见上述 Windows 与 WSL 环境。
- 只想跑其中几项时，把 `check-steps` 换成对应目标，例如 `make docs-check ops-check vet test`。每次同步都会删掉副本里构建出的网页（`internal/webui/dist`），所以在副本里直接 `go test ./internal/webui` 之前先运行 `make web-build`，否则它报 `embedded web UI is not built`。

## 结果

- 在最终报告或 PR 中写明 `PASS` 或失败的目标，并给出日志路径，例如 `~/anas-check/<检出名>.log`。
- 失败时先读日志尾部，修复当前变更引起的问题后重跑同一命令。与当前变更无关的失败如实报告，不要绕过。
- Web 测试每个用例最多 20 秒、`findBy…` 与 `waitFor` 最多等 5 秒（[`vite.config.ts`](../../../web/vite.config.ts)、[`setup.ts`](../../../web/src/test/setup.ts)），给与其他会话共用 CPU 的开发机留出余量，不要在单个用例或命令行上另设。本机负载极高时仍有个别用例超时或 `findBy…` 找不到元素：先在副本的 `web/` 中运行 `npx vitest run <失败的文件>` 单独重跑；通过的话，在报告中写明是负载导致的超时；`-k` 已让其余各步照常跑完，日志里没有别的失败就不必再跑。负载不高时单独重跑仍失败，就不是等待时间的问题，按缺陷调查，不要再放宽上限。

# 部署并验收 Venus 剪辑中心

状态：draft（目标构建待本机和实验 NAS 分别验收）
更新时间：2026-12-11

## 目的

用同一目标提交的签名软件包和内容，在本机 WSL 容器及实验 NAS 分别走一遍实测。从 A-NAS 桌面打开「剪辑中心」，用真实素材完成上传、分析、VNAS 规划和生成，在成片页预览一条时间线，最后导出并下载 1080p MP4。[#948 本机搭建](https://github.com/zhongwater123/A-NAS/issues/948)、[#938 代理片验收](https://github.com/zhongwater123/A-NAS/issues/938)

## 前提与风险

- 构建使用 x86_64 Linux，Windows 开发机使用 WSL。构建与暂存需要所需内容库的读取权限与发布授权，安装需要目标设备的 root 会话和普通测试成员账号。[部署 A-NAS 软件包](deploy-a-nas-packages.md)
- 按 SSH 手册核对实验 NAS 主机与指纹，选空闲时间窗，记录现有产品版本、剪辑开关、曲库和示例。保留旧签名源、旧版本的内容和原有数据。安装会重启产品服务，也可能升级 Docker、Caddy。先确认回滚路径。[实验 NAS 的 SSH](bootstrap-experimental-nas-ssh.md)
- 准备同一次拍摄、有不同场景的短视频，合计原片时长应明显长于成片，另备一首获准内测、已有拍点和段落分析的歌曲。VNAS 规划会把作品的文字描述发给 DeepSeek，也要事先征得同意。
- 卡片描述交给外部接口的内测（#648）已经回退，卡片描述只在本机写。设备上还留着当时的配置时，以 root 删掉 `/etc/systemd/system/anas-ai.service.d/describe-remote.conf` 和 `/etc/a-nas/describe-remote.env`，执行 `systemctl daemon-reload` 与 `systemctl stop anas-ai.service`，再确认 `systemctl show anas-ai.service -p PrivateNetwork` 是 `PrivateNetwork=yes`，否则 AI Worker 仍能联网（ADR 0016）。
- 软件包或内容不符、数据卷没有独立挂载或变为只读、体检有 `FAIL`、本轮所需的 VNAS 探测失败时，停在对应步骤。实验 NAS 的产品包来自 `main`，整合构建必须包含该机器当前提交，否则会回退照片库和家庭库中目标分支缺少的迁移。只从已合并本轮变更的 `videocut-center` 出整合构建，单分支预览包可能采用不同的 `videocut.db` 迁移编号。曾装过单分支预览包的环境先恢复装预览包前的数据库副本，或用新测试卷做本轮验收。

## 固定目标并核对内容

1. 从实验 NAS 的 `dpkg-query -W -f='${Version}\n' a-nas` 输出和发布记录确认已装包的提交。在构建机取到所需提交与发布标签，在干净检出中固定目标。将占位符换成已部署提交及本轮批准的目标提交的完整 SHA。若祖先检查失败，先同步包含已部署提交的 `main` 到 `videocut-center`，检查产品数据库的迁移顺序，再重新构建。

   各数据库的迁移序列由 `internal/` 下定义 `[]sqlitedb.Step` 的文件给出，下面的命令在已部署和目标两个版本里现查这些文件，删掉或改名的也会列出（如 `internal/photos/catalog.go`、`internal/videocut/db/schema.go`）。逐库查看 `git diff`，确认已部署的每一步及其 `Up`、`Down` 内容和顺序都保留，目标版本只在序列末尾追加新步骤。发现改动、删除、重排或在已有步骤之间插入迁移时，先停止构建并修正。提交祖先关系不能代替这项检查。

   ```bash
   target='<目标完整提交 SHA>'
   installed='<实验 NAS 已安装构建的完整提交 SHA>'
   (
     set -eu
     test -z "$(git status --porcelain)"
     git fetch --tags origin main videocut-center
     git merge-base --is-ancestor "$installed" "$target"
     git merge-base --is-ancestor "$target" origin/videocut-center
     git switch --detach "$target"
     test "$(git rev-parse HEAD)" = "$target"
     git rev-parse HEAD
     bash scripts/release-version.sh
     git grep -l 'sqlitedb.Step' "$installed" "$target" -- 'internal/*.go' ':!*_test.go' |
       sed 's/^[^:]*://' | sort -u | xargs -r git diff "$installed" "$target" --
   )
   ```

2. 构建前按 [#948](https://github.com/zhongwater123/A-NAS/issues/948) 的前五项检查：

   | 当时卡在哪里 | 如何确认 |
   | --- | --- |
   | systemd 镜像缺 `anas.image.inputs` | 用 `bash scripts/check-system-test-env.sh --image "$image"`。缺标签或输入哈希不同，在本机用 `bash scripts/build-system-test-image.sh "$image"` 重建并复查，直到输出 `environment matches`。共享机器先找匹配镜像，自己重建时用独立标签。 |
   | WSL 找不到 `gh` | 在 WSL 用 `command -v gh` 和 `gh --version` 检查。使用 WSL 原生 `gh` 时确认当前账号能读资产仓库。需要使用 Windows `gh.exe` 时，下载目录使用 `wslpath -w "$model_dir"` 转成 Windows 路径后传给 `gh.exe release download --dir`，然后在 WSL 按目标检出的清单核对大小与 SHA-256。 |
   | 同名 Qwen 文件的哈希不同 | 用 `bash scripts/fetch-models.sh "$model_dir"` 或追加指定清单。大小和 SHA-256 以当前提交 `deploy/models/` 的清单为准；有 `parts` 时按脚本处理分片。 |
   | 内容库里的模型用了符号链接 | 按内容库布局复制实际文件，用 `stat -c '%s' "$file"` 和 `sha256sum "$file"` 核对。校验脚本的 `stat` 默认量的是链接本身。 |
   | 本机重建 Hermes 的哈希变了，旧 AI 运行环境的 ID 也不同 | 从 A-NAS-assets 取 `ai/assistant/runtime.json` 固定的 Hermes 归档，并按通用手册找到这版的 AI Worker、搜索运行环境。缺当前 ID 的归档时按手册的构建流程解决。内容检查通过才继续，旧 ID 或替身不能充当目标产物。 |

   `image` 是测试镜像标签（默认 `anas-systemd:trixie`），`model_dir` 是 WSL 模型目录，`file` 是要核验的内容文件。[镜像环境检查](../../scripts/check-system-test-env.sh)、[模型下载](../../scripts/fetch-models.sh)、[内容校验](../../scripts/lib/content.sh)、[内容库恢复](deploy-a-nas-packages.md#恢复内容库中的运行环境)

3. 检查通过后按通用装包手册完成发布门禁和签名，记录完整 SHA、发布输出的 Debian 版本号、软件源位置、签名指纹与 keyring SHA-256。两处都使用这次构建的产物。若验收还要能导入新配乐，用该检出和相同产品版本另行构建 `a-nas-videocut-music`。[部署 A-NAS 软件包](deploy-a-nas-packages.md)、[配乐分析](enable-videocut-music.md)

## 本机 WSL 安装环境

使用专用测试容器和数据卷。实验 NAS 直接使用现有数据卷和局域网地址。

1. 在 WSL 确认 `ps -p 1 -o comm=` 显示 `systemd`、`docker info` 能连接预定的 Docker daemon。另开 Windows 终端并保留 WSL 会话，将 `Ubuntu` 替换为实际发行版：

   ```powershell
   wsl.exe -d Ubuntu -- sleep infinity
   ```

   #948 的 WSL 空闲退出会关闭整个发行版，Docker 和容器一起停。重启策略在 Docker daemon 运行时才起作用。

2. 准备测试用 Btrfs 卷和签名软件源。容器没有真实数据盘时，以系统测试的 loop 卷、`spaces` 子卷、`.a-nas-volume.json` 和 `lsblk` fixture 为参考，使用专用测试环境的卷和磁盘身份配置。整套系统测试会自动移除它启动的容器。交互验收另外启动带名字的容器，只监听本机端口。[系统测试的卷初始化](../../scripts/system-test.sh)

   对于宿主机挂载的卷，确认容器名、端口未被占用，把 `image` 保持为已核验的镜像标签，把 `volume` 和 `repo_dir` 分别设为测试卷挂载点、签名软件源的 WSL 绝对路径。路径须在 Docker daemon 所在环境可见。在 WSL 执行：

   ```bash
   name=anas-venus-acceptance
   (
     set -eu
     bash scripts/check-system-test-env.sh --image "$image"
     test "$(findmnt -n -M "$volume" -o FSTYPE)" = btrfs
     [[ ",$(findmnt -n -M "$volume" -o OPTIONS)," == *,rw,* ]]
     test -s "$volume/.a-nas-volume.json"
     test -d "$repo_dir/dists"
     test -d "$repo_dir/pool"
     docker run -d --name "$name" --restart no --privileged \
       --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
       --tmpfs /run --tmpfs /run/lock \
       --mount "type=bind,src=$volume,dst=/srv/a-nas/data" \
       --mount "type=bind,src=$repo_dir,dst=/var/local/a-nas-repository,readonly" \
       -p 127.0.0.1:18938:80 "$image"
   )
   ```

   使用容器内 loop 卷时，另起一个测试容器。`loop_dir` 是 WSL 中专用于本次验收的空目录，`source_dir` 是上面核对过的检出路径。保留前面的镜像检查和签名源检查，并确认同一个测试端口尚未被占用。容器入口在每次启动时先将根挂载设为递归共享，再启动 systemd，让产品服务创建的私有挂载命名空间能收到后续的卷挂载和卸载事件。

   ```bash
   name=anas-venus-loop
   (
     set -eu
     mkdir -p "$loop_dir"
     loop_contents=$(ls -A "$loop_dir")
     test -z "$loop_contents"
     docker run -d --name "$name" --restart no --privileged \
       --label a-nas.test-volume=venus-loop \
       --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
       --tmpfs /run --tmpfs /run/lock \
       --mount "type=bind,src=$loop_dir,dst=/var/lib/anas-test-volume" \
       --mount "type=bind,src=$source_dir,dst=/src,readonly" \
       --mount "type=bind,src=$repo_dir,dst=/var/local/a-nas-repository,readonly" \
       --entrypoint /bin/bash -p 127.0.0.1:18938:80 "$image" \
       -c 'mount --make-rshared / && exec /sbin/init'
   )
   ```

   只对这个新建的容器运行以下命令。格式化的目标是新建的稀疏文件，设备名由 loop 挂载分配。`lsblk` 替身从同一检出的系统测试取磁盘描述，避免在测试容器内依赖宿主机真实磁盘。

   ```bash
   (
     set -eu
     test "$(docker inspect -f '{{index .Config.Labels "a-nas.test-volume"}}' "$name")" = venus-loop
     docker exec -i "$name" bash -se <<'SETUP_VENUS_LOOP'
   backing=/var/lib/anas-test-volume/venus.img
   volume=/srv/a-nas/data
   volume_uuid=11111111-2222-4333-8444-555555555555
   mountpoint -q /var/lib/anas-test-volume
   test ! -e "$backing"
   if findmnt -n -M "$volume" >/dev/null; then
     echo "已有挂载，停止创建演示数据卷：$volume" >&2
     exit 1
   fi
   truncate -s 64G "$backing"
   mkfs.btrfs --quiet --uuid "$volume_uuid" "$backing"
   install -d "$volume"
   mount -o loop "$backing" "$volume"
   test "$(findmnt -n -M "$volume" -o UUID)" = "$volume_uuid"
   btrfs subvolume create "$volume/spaces"
   printf '{"filesystemUuid":"%s","formatVersion":1}\n' "$volume_uuid" > "$volume/.a-nas-volume.json"
   printf '%s %s btrfs loop 0 0\n' "$backing" "$volume" >> /etc/fstab
   fixture=$(sed -n '/^{"blockdevices":\[$/,/^]}$/p' /src/scripts/system-test.sh)
   test -n "$fixture"
   printf '%s\n' "$fixture" | python3 -m json.tool >/dev/null
   { printf '%s\n' '#!/bin/sh' "cat <<'LSBLK_JSON'"; printf '%s\n' "$fixture" LSBLK_JSON; } > /usr/local/sbin/lsblk
   chmod 0755 /usr/local/sbin/lsblk
   systemctl daemon-reload
   SETUP_VENUS_LOOP
   )
   ```

   继续安装软件包，并在首次安装后按下节写入卷计划。这个容器保持手动启动，后续启动时由 systemd 按 `/etc/fstab` 挂载 loop 卷。启动后核对 `/srv/a-nas/data`、卷标记和 `spaces` 子卷，再开始验收。回滚测试环境时停止此容器，保留镜像文件供检查。重建时用新的空目录和新的容器名。

3. 容器初次启动时关闭自动重启。对于宿主机挂载的卷，只有确认 WSL 的 `/etc/fstab` 或 mount unit 总能在 Docker 启动前挂好 bind 源时，才用 `docker update --restart=unless-stopped "$name"` 启用自动重启。其余情况先用 `docker update --restart=no "$name"` 关闭已有容器的自动启动，再按手动启动流程操作。每次手动启动前，宿主机挂卷方式先确认 bind 源已经挂载，再运行 `docker start "$name"`；容器内 loop 卷方式先确认 `$loop_dir/venus.img` 存在，再运行同一命令。完成下一节的安装和 loop 卷计划登记后，重启一次专用容器并检查：

   ```bash
   docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$name"
   docker exec "$name" findmnt -n -M /srv/a-nas/data -o TARGET,SOURCE,FSTYPE,OPTIONS
   docker exec "$name" test -s /srv/a-nas/data/.a-nas-volume.json
   docker exec "$name" a-nas-check
   ```

   采用自动重启时策略应为 `unless-stopped`。卷须独立挂载且为 Btrfs、`rw`，卷标记和已建作品应该仍在。容器内 loop 卷还要用 `docker exec "$name" findmnt -n -M / -o PROPAGATION` 确认根挂载为 `shared`。若重启后只剩空目录，停用该容器，先恢复挂载。

## 安装并打开剪辑中心

1. 在容器内和实验 NAS 上都先核对数据卷和版本来源。确认挂载输出中的设备是记录的测试卷，挂载目标是 `/srv/a-nas/data`，文件系统是 Btrfs 且为读写。然后按通用手册核对公钥并配置签名源。用 `apt-cache policy` 核对固定版本的来源及优先级。如果其它源也提供同一版本，调整本次安装的启用源和优先级，再核对 `--print-uris` 显示的包 URI 来自记录的签名仓库。

   ```bash
   findmnt -n -M /srv/a-nas/data -o TARGET,SOURCE,FSTYPE,OPTIONS
   test -s /srv/a-nas/data/.a-nas-volume.json
   version='<本次发布输出的 Debian 版本>'
   apt-cache policy a-nas a-nas-host a-nas-docker-policy
   apt-get --print-uris --download-only --reinstall install --no-install-recommends \
     a-nas="$version" a-nas-host="$version" a-nas-docker-policy
   apt-get -s --reinstall install --no-install-recommends a-nas="$version" a-nas-host="$version" a-nas-docker-policy
   ```

   核对模拟结果中的产品版本、内容依赖与移除项。如果有 `a-nas-console`，来源核对、模拟和安装都加 `a-nas-console="$version"`。已缓存产物没有列出 URI 时，用 `mktemp -d` 创建专用空目录，并在本次来源核对、模拟和实际安装中都带上 `-o Dir::Cache::archives=<该目录>`。从已核对的签名仓库执行实际安装。

   ```bash
   apt-get --reinstall install --no-install-recommends -o Dpkg::Options::=--force-confold \
     a-nas="$version" a-nas-host="$version" a-nas-docker-policy
   ```

   仅对前面新建的 `venus-loop` 容器，在首次装包后从 WSL 执行以下命令。安装会自动启动 `anas-api`，其首次启动会创建并迁移 `/var/lib/a-nas/storage.db`。等 `/healthz` 就绪后停止共享服务和 API，以 `a-nas` 身份登记成功的卷计划，再启动这两个服务。`anas-api` 启动时加载 `storage_plans`，文件空间校验使用其中的 `volume.filesystemUuid`。磁盘 ID 按 `lsblk` 替身中数据盘的 WWN 计算，卷 UUID 从已挂载的 Btrfs 卷读取，并与建卷时写入的标记核对。[系统测试的卷计划登记](../../scripts/system-test.sh)

   ```bash
   (
     set -eu
     test "$(docker inspect -f '{{index .Config.Labels "a-nas.test-volume"}}' "$name")" = venus-loop
     docker exec -i "$name" bash -se <<'RECORD_VENUS_LOOP'
   volume=/srv/a-nas/data
   volume_uuid=$(findmnt -n -M "$volume" -t btrfs -o UUID)
   test -n "$volume_uuid"
   test -d "$volume/spaces"
   python3 -c 'import json, sys; sys.exit(json.load(open(sys.argv[1]))["filesystemUuid"] != sys.argv[2])' \
     "$volume/.a-nas-volume.json" "$volume_uuid"
   data_disk="disk:$(printf 'a-nas:disk:v1\0wwn:0x5000000000000002' | sha256sum | cut -c1-32)"
   curl -fsS --retry 20 --retry-connrefused --retry-delay 1 --max-time 2 http://127.0.0.1:8080/healthz >/dev/null
   systemctl stop anas-shares.service anas-api.service
   setpriv --reuid=a-nas --regid=a-nas --init-groups python3 - "$data_disk" "$volume_uuid" <<'PY'
   import json, sqlite3, sys
   from datetime import datetime, timezone

   disk, uuid = sys.argv[1:]
   now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
   plan = {"id": "plan:venus-loop", "diskId": disk, "diskModel": "System Test HDD", "capacityBytes": 68719476736,
           "fingerprint": "", "signatures": [], "confirmationPhrase": "", "actions": [], "state": "succeeded",
           "createdAt": now, "expiresAt": now,
           "volume": {"id": "volume:data", "diskId": disk, "filesystemUuid": uuid, "state": "available"}}
   db = sqlite3.connect("file:/var/lib/a-nas/storage.db?mode=rw", uri=True)
   db.execute("""
       INSERT INTO storage_plans(id, document_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET document_json=excluded.document_json, updated_at=excluded.updated_at
   """, (plan["id"], json.dumps(plan), now))
   db.commit()
   PY
   systemctl start anas-api.service anas-shares.service
   curl -fsS --retry 20 --retry-connrefused --retry-delay 1 --max-time 2 http://127.0.0.1:8080/healthz >/dev/null
   RECORD_VENUS_LOOP
   )
   ```

   安装后核对产品版本和服务体检。

   ```bash
   dpkg-query -W -f='${Package} ${Version}\n' a-nas a-nas-host
   dpkg-query -W -f='${Depends}\n' a-nas
   apt-get check
   a-nas-check
   ```

   两个产品包同版，版本等于已记录的目标，`apt-get check` 无依赖错误，`a-nas-check` 无 `FAIL`。[通用装包步骤](deploy-a-nas-packages.md#步骤)

2. 先确认目标允许启用剪辑，并记录原有开关。已有自定义配置时先核对归属与生效值，避免覆盖。从 #669 之前的版本升级时，先将只设旧开关的 `montage-demo.conf` 备份并移出 drop-in 目录，旧 `montage/` 数据保留给回滚。目标没有现用剪辑开关时，由 root 执行：

   ```bash
   conf=/etc/systemd/system/anas-api.service.d/videocut-demo.conf
   (
     set -eu
     install -d -m 0755 "$(dirname "$conf")"
     set -o noclobber
     printf '[Service]\nEnvironment=ANAS_VIDEOCUT_ENABLED=1\n' > "$conf"
     systemctl daemon-reload
     systemctl restart anas-api.service
   )
   ```

   如果生效值已明确设置为 `0`，先备份提供该值的配置文件，再在获准启用的目标上把同一处设置改为 `1`。执行上面的 daemon-reload 和服务重启，保留备份供回滚。成员重新登录后，A-NAS 桌面显示「剪辑中心」，已登录请求 `GET /api/v1/videocut` 返回 `204`。该请求只确认入口，后续需用真实作品跑工作服务。[产品服务的入口开关](../../cmd/anas-api/videocut.go)

3. 单独安装实际的内测曲库和示例作品。打开开始页确认示例卡可打开，打开准备页确认能选歌并试听。预处理曲库用于这次最小样本；如果验收也要导入一首新曲，安装对应版本的配乐分析包、核对 `anas-videocut-music.socket`，导入一首曲库里没有的测试曲并等分析完成。[内置曲库](install-videocut-catalog.md)、[配乐分析](enable-videocut-music.md)、[示例作品](install-videocut-sample.md)

4. 管理员在「设置 → VNAS」确认设备的 DeepSeek 密钥状态为 `accepted`，再用测试成员的 VNAS 完成一次普通对话。安装后以 root 运行 `a-nas-check` 检查依赖，并确认规划服务在运行。密钥缺失时体检会说明规划服务为何未启动。

   ```bash
   a-nas-check
   systemctl is-active anas-videocut-planner.service
   ```

5. 如需部署有授权的主页背景，先备份原有文件，再以 `a-nas-videocut` 为用户与组把 `hero.mp4` 和 `hero.jpg`（0640）安装到 `/srv/a-nas/data/videocut/hero/`（0750）。两份文件对设备上的所有登录成员可见。[背景片](../architecture/videocut-center.md#网页)

### 从改名前的 Montage 升级

- 安装前记录 `montage-demo.conf` 的**剪辑开关**及来源并备份该配置。升级时记下包生成的数据库备份目录，系统盘为 `/var/backups/a-nas`，数据卷为 `/srv/a-nas/data/.a-nas-backups`。两处各只保留最近两份，再装两次就会淘汰升级前那份，所以升级完成后立即把数据卷上本次的备份目录（含相册库 `photos/catalog.db`）另存到不会轮换的位置，保留到确定不再回滚。以后退回改名前的版本时留下的那份备份也要立即另存（见下方[回滚或恢复](#回滚或恢复)）。保留数据卷上的 `montage/` 和 `a-nas-montage` 账号供回滚。#669 之后新账号是 `a-nas-videocut`，新版从 `videocut/` 初始化，旧项目记录留在原目录，已经存入相册的成片仍可访问。
- 安装后按上面第 2 步把旧开关换成 `ANAS_VIDEOCUT_ENABLED`。已有授权的背景片仍在 `montage/hero/` 时，可以用原文件作为第 5 步的安装来源。需要配乐分析时核对新包和运行环境，见[旧版配乐分析包的迁移](enable-videocut-music.md)。
- 新版启动后先看剪辑服务的授权对账日志。对账只撤销剪辑中心自己建过、已不在的项目留下的授权（`videocut.db` 的 `own_projects`）；改名前 Montage 项目的相册授权不归剪辑中心管，一律保留，回到旧版本时旧项目照常打开自己的视频。旧授权在第一次对账时记为 `keeping a photo grant VideoCut did not make`，不应有针对它们的 `revoking a photo grant no project holds`，也不应有持续的 `revoking a photo grant failed; trying again later`。没有旧授权的机器可能两种日志都没有。若当时相册尚未就绪，等待维护循环重试，确认原有相册成片仍能播放，再建验收作品。
- 加入 `own_projects` 之前的剪辑中心版本会在启动时撤销这些旧授权，不论剪辑开关是否打开。已经装过那种版本的机器，旧授权已撤销，相册不允许重新登记，退回旧版本后旧项目回 `409 grant_revoked`。没有自动恢复：只能用升级前另存的相册库恢复，恢复会丢掉之后相册的全部改动，先确认再做。

## 验证

本机打开 `http://127.0.0.1:18938`，实验 NAS 用已确认的局域网地址。两边的 `/healthz` 均应返回 `{"status":"ok"}`。开始实测时，在各自目标上运行 `started_at=$(date --iso-8601=seconds)`，将输出时间记录到验收结果。用相同样本在两处各做一遍：

1. 用测试成员登录 A-NAS 桌面，打开「剪辑中心」，选本机视频，等导入清单读完后点「下一步」。记录作品 ID 和选中段数，核对准备页的素材、比例和风格，选择已分析的曲库歌并试听。
2. 确认 NAS 没有其他作品占用上传名额，再点「开始生成」。原视频从这一步上传。观察上传和分析的实际计数。等上传完成后刷新并重新打开同一作品，确认分析或生成继续。记录上传和分析用时、计数与失败或跳过原因。
3. 观察「上传」「分析」「生成」三条进度。记录「正在等待 VNAS」「VNAS 正在规划」「正在拼接成片」以及生成百分比出现时的阶段。阶段过短时以作品状态和同一时段的服务日志核对，记录实际观测到的情况。确认 VNAS 交回规划并生成一条时间线。生成中和成片后的时间线均不显示独立音乐行，配乐在播放器验证。
4. 点几个镜头，再连续播放跨镜头的一段，确认有画面、有配乐，切点与时间线一致。缩小桌面内剪辑窗口，记下浏览器和 Venus 窗口宽度，核对播放器、时间线、导航与导出入口可用。代理片专项按 [#938](https://github.com/zhongwater123/A-NAS/issues/938) 另外验收。
5. 导出前用时间线接口 `GET /api/v1/videocut/projects/<作品 ID>/timeline` 的 `duration` 记录总时长。点「导出」并下载 MP4，核对画面、音轨和时长，时长与时间线的差值最多 0.1 秒。横屏应为 1920×1080，竖屏应为 1080×1920。将 `downloaded_mp4` 设为下载文件的实际路径。

   ```bash
   ffprobe -v error -show_entries stream=codec_type,width,height:format=duration \
     -of json "$downloaded_mp4"
   ```

如需定位失败，按本轮开始时间筛选日志。卡片描述、成员 VNAS 规划、代理片或导出分别按相应服务排查：

```bash
journalctl --since "$started_at" -u anas-videocut.service -u anas-photos.service \
  -u anas-ai.service -u anas-api.service -u anas-videocut-planner.service \
  -u anas-videocut-compute.service -u 'anas-assistant-plan@*.service' -u 'anas-ffmpeg@*.service'
```

每处记录完整 SHA、产品版本、软件源、数据卷挂载和体检结果、样本及曲库标识、作品 ID、阶段用时、预览和下载结果、证据位置。日志和截图去掉密钥、会话、客户信息及媒体数据。两处实测后再更新手册状态。[实验 NAS 验收清单](accept-features-on-experimental-nas.md#剪辑中心)

## 回滚或恢复

- 停止本轮新任务。移除仅本次新增的 `videocut-demo.conf` 或恢复原开关，执行 `systemctl daemon-reload` 和 `systemctl restart anas-api.service`。保留升级前备份的 `montage-demo.conf` 供下方旧版本回滚。作品与成片的数据目录仍是 `/srv/a-nas/data/videocut/`。
- 按各手册恢复原配乐分析及曲库和示例作品。若装了背景片，恢复原备份或移走仅本次新增的两份文件，再进主页确认。[曲库回滚](install-videocut-catalog.md#回滚或恢复)、[配乐分析回滚](enable-videocut-music.md#回滚或恢复)、[示例作品回滚](install-videocut-sample.md#回滚或恢复)
- 回退软件包前，确认签名源还能提供旧版本和依赖。若本次另装了同版配乐分析包，先卸掉该包或将匹配旧版本的配乐包纳入同一次降级计划。按通用手册降级产品相关包。只有自动反向迁移失败或体检提示数据库打不开时，才按手册恢复升级前副本。先确认恢复会丢失的变更，再操作。回到改名前的版本时，在旧包就绪后恢复备份的 `montage-demo.conf`，执行 `systemctl daemon-reload` 和 `systemctl restart anas-api.service`。成员重新登录后复查旧入口，以及旧包版本、数据卷、`a-nas-check` 和原有桌面功能，记录演练结果。[装包回滚](deploy-a-nas-packages.md#回滚或恢复)
- 退回改名前的版本时，正在换下的剪辑中心版本的 prerm 在旧包删除其单元之前，先停下根的规划器（`anas-videocut-planner.service`）、规划用的套接字和剪辑服务。退回后确认 `pgrep -f '[v]ideocut-planner\.py'` 与 `pgrep -u a-nas-videocut` 都没有输出（方括号让命令不匹配运行它的 shell 自己）。从没有这项修复的剪辑中心版本退回时，规划器会以 root 一直运行到重启：趁它还在，执行 `systemctl stop anas-videocut-planner.service`，或者重启。
- 退回后旧项目的授权仍在（见上方“从改名前的 Montage 升级”），旧项目能正常打开自己的视频。反过来，改名前 Montage 的对账会撤销它不认识的授权：退回后约一分钟，剪辑中心作品的相册授权被撤销，而相册不允许为同一个作品重新登记已撤销的授权。`videocut.db` 不受影响（旧版本不打开它），再升级回剪辑中心后作品还在，代理片能预览，但用不了相册里的视频，进行中的任务以 `too_few_assets` 失败。升级前另存的相册库救不回它们：作品是升级之后才建的，那份库里没有它们的授权和上传。有重要草稿的设备不要退回改名前的版本；已经退回的，按下一条恢复。
- 用退回那一刻的相册库救回剪辑中心作品（2026-12-22 在本机容器演练过）。代价是从退回到恢复为止相册的全部改动：这期间新上传的照片和视频，恢复后相册服务对账时会删掉它们的文件（日志 `orphanObjectsRemoved`）；还在回收站里的照片回到图库；已经永久删除的（彻底删除、清空回收站，或在回收站里过了 15 天），原文件已经没了，恢复后只剩打不开的记录：详情还在，原图和缩略图都打不开，相册对账记 `missingObjects`，要在图库里再删一次；退回期间删除完成的账号，它的私人图库连同照片、相册、人物、文字的记录都会回来，却没有账号能管理（管理员也看不到），删除时交给管理员的那个相册反而没了：账号删除里相册那一步只执行一次，账号库 `control.db` 不随之恢复，不会再删。**退回期间删除过账号的设备不要用这个办法恢复**，第 3 步的核对会列出这种账号；相册、标签、人物等改动回到退回那一刻。先确认这些代价再做。
  1. 退回后立即另存这次的备份：再装两次就会被淘汰。改名前版本的 preinst 在 `/srv/a-nas/data/.a-nas-backups/` 留下 `<时间>-<被换下的剪辑中心版本>`，例如 `20270105T080000Z-1.2.0`（名字里是换下的版本，不是要装的旧版本；里面有相册库和 `montage.db`，没有 `videocut.db`，也不需要）。在同一目录下另存为不以数字开头的名字，轮换不会碰它，`--reflink=auto` 与原文件共用数据块，几乎不占空间；它防的是轮换，不防坏盘。

     ```bash
     cd /srv/a-nas/data/.a-nas-backups && cp -a --reflink=auto <时间-剪辑中心版本> keep-<时间-剪辑中心版本>
     ```

  2. 下载保存这期间新上传、要留下的照片和视频。
  3. 重新装回剪辑中心后尽早恢复，不要在改名前的版本上恢复：旧对账一分钟内会再撤销一次，旧版本打开时还会把相册库降到它的迁移步数，删掉剪辑中心的回执与测量表。只恢复相册库，不要套用[装包回滚](deploy-a-nas-packages.md#回滚或恢复)里恢复全部数据库的步骤，`videocut.db` 保持原样。先以 root 运行下面的只读核对：另存的相册库版本不能高于现在的（低的会在启动时按迁移补齐）；列出了账号已删除的图库所有者时，不要用这个办法恢复（见上方代价）。

     ```bash
     saved=/srv/a-nas/data/.a-nas-backups/keep-<时间-剪辑中心版本>
     python3 - "$saved/photos/catalog.db" /srv/a-nas/data/photos/catalog.db /var/lib/a-nas/control.db <<'PY'
     import sqlite3, sys
     saved, live, control = (sqlite3.connect(f"file:{p}?mode=ro{'&immutable=1' if p == sys.argv[1] else ''}", uri=True) for p in sys.argv[1:])
     print("版本：另存", saved.execute("PRAGMA user_version").fetchone()[0], "，现在", live.execute("PRAGMA user_version").fetchone()[0])
     users = {row[0] for row in control.execute("SELECT id FROM users")}
     gone = [row[0] for row in saved.execute("SELECT DISTINCT owner_user_id FROM libraries WHERE kind = 'private'") if row[0] not in users]
     print("账号已删除的图库所有者：", " ".join(gone) or "无")
     PY
     ```

     核对无误后执行下面这段。它先把现有相册库存进 `catalog-before-restore`，用来撤回；这个目录已经存在时，说明恢复过一次，命令在停任何服务之前就拒绝。中途失败会自动放回原来的库并启动服务；连放回也失败时，相册、剪辑和产品服务保持停止，相册库可能已经不在或不完整，不要手动启动相册服务：先排除原因（例如数据卷满了），再执行下面第二段，把 `catalog-before-restore` 里原来的库装回去并启动服务。原库已放回、服务已启动的，删掉 `catalog-before-restore` 后可以重试。

     ```bash
     (
       set -eu
       saved=/srv/a-nas/data/.a-nas-backups/keep-<时间-剪辑中心版本>
       kept=/srv/a-nas/data/.a-nas-backups/catalog-before-restore
       photos=/srv/a-nas/data/photos
       sockets='anas-photos-grants.socket anas-photos-assistant.socket anas-videocut-assistant.socket anas-companion-assistant.socket'
       services='anas-photos.service anas-videocut.service anas-api.service'
       put() { # DIR: DIR 里的 catalog.db 与非空的 -wal 成为相册服务的库；用 && 连起来，在 if 里调用时失败也能返回
         rm -f "$photos/catalog.db-wal" "$photos/catalog.db-shm" &&
           install -o a-nas-photos -g a-nas-photos -m 0600 "$1/catalog.db" "$photos/catalog.db" &&
           if [[ -s "$1/catalog.db-wal" ]]; then install -o a-nas-photos -g a-nas-photos -m 0600 "$1/catalog.db-wal" "$photos/catalog.db-wal"; fi
       }
       test -f "$saved/photos/catalog.db"
       if [[ -e "$kept" ]]; then echo "$kept 已存在：恢复过一次" >&2; exit 1; fi
       replaced=false
       finish() {
         local status=$?
         if ((status != 0)); then
           if $replaced && ! put "$kept/photos"; then
             echo "失败，也放不回原来的相册库（在 $kept/photos）：服务保持停止，不要启动相册服务；排除原因后执行手册里装回原库的那段" >&2
             return
           fi
           echo "失败，原来的相册库在原处，服务已重新启动" >&2
         fi
         systemctl start $services
         systemctl start $sockets
       }
       trap finish EXIT
       systemctl stop $sockets
       systemctl stop $services
       rm -rf "$kept.incoming"
       mkdir -p "$kept.incoming/photos"
       cp -a --reflink=auto "$photos/catalog.db" "$kept.incoming/photos/"
       if [[ -s "$photos/catalog.db-wal" ]]; then cp -a --reflink=auto "$photos/catalog.db-wal" "$kept.incoming/photos/"; fi
       mv "$kept.incoming" "$kept"
       replaced=true
       put "$saved/photos"
     )
     a-nas-check
     ```

     恢复与放回都失败、排除原因之后，装回原来的库：

     ```bash
     (
       set -eu
       kept=/srv/a-nas/data/.a-nas-backups/catalog-before-restore/photos
       photos=/srv/a-nas/data/photos
       test -f "$kept/catalog.db"
       systemctl stop anas-photos-grants.socket anas-photos-assistant.socket anas-videocut-assistant.socket anas-companion-assistant.socket
       systemctl stop anas-photos.service anas-videocut.service anas-api.service
       rm -f "$photos/catalog.db-wal" "$photos/catalog.db-shm"
       install -o a-nas-photos -g a-nas-photos -m 0600 "$kept/catalog.db" "$photos/catalog.db"
       if [[ -s "$kept/catalog.db-wal" ]]; then install -o a-nas-photos -g a-nas-photos -m 0600 "$kept/catalog.db-wal" "$photos/catalog.db-wal"; fi
       systemctl start anas-photos.service anas-videocut.service anas-api.service
       systemctl start anas-photos-grants.socket anas-photos-assistant.socket anas-videocut-assistant.socket anas-companion-assistant.socket
     )
     a-nas-check
     ```

  4. 核对：剪辑服务的日志在恢复之后没有 `revoking a photo grant no project holds`，改名前项目的授权照常保留；作品的视频列表回到可用。恢复前已经失败为 `too_few_assets` 的作品，在作品页点“重试”，生成继续。重启一次 `anas-videocut.service`，一分钟后再核对一遍。要撤回恢复，把上面那段命令里的 `saved` 换成 `/srv/a-nas/data/.a-nas-backups/catalog-before-restore`、`kept` 换成 `/srv/a-nas/data/.a-nas-backups/catalog-before-undo`，再执行一次：现在的库先存进 `catalog-before-undo`，再放回恢复之前的库，恢复之后相册的改动随之丢掉。确认不再需要后，再删掉这些目录。

  已经做出的卡片和窗口在备份的相册库里，恢复后不必重新分析。退回超过 7 天的例外：相册删掉了没有授权引用的分析结果（[剪辑分析的保留](../architecture/videocut-center.md#剪辑分析)），向量索引里的窗口点也随之删除；恢复后相册库里有、索引里没有，要等相册对向量索引的每日对账补回（[向量索引](../architecture/vector-index.md)）。演练只核对了授权、作品打开、代理片和帧预览、重试与重启后的对账；分析、规划、渲染和导出因测试环境没有真实的 AI 运行环境没有验证，7 天后的情形也没有实测。
- 降回实验 NAS 原来的 `main` 构建时，用升级前记录核对照片库、家庭库和样本数据。降级会按目标版本撤销新增迁移。装过单分支预览包的测试卷，按上面的前提先恢复对应版本的 `videocut.db` 副本再启动；可丢弃的测试则新建卷。恢复前先确认要保留的验收记录与素材。
- 本机容器验收结束后执行 `docker stop "$name"`，再退出保持 WSL 的终端。下次启动前先恢复卷挂载，保留测试卷和记录供复核。

## 关联

- [Venus 规格](../specs/venus.md)、[生成与进度](../architecture/venus-generate.md)、[成片页](../specs/venus-cut.md)、[VNAS 规划会话](../architecture/videocut-planning-session.md)
- [产品开关](../../cmd/anas-api/videocut.go)、[数据库迁移](../../internal/sqlitedb/migrate.go)、[系统测试](../../scripts/system-test.sh)、[#952 Venus 修复清单](https://github.com/zhongwater123/A-NAS/issues/952)

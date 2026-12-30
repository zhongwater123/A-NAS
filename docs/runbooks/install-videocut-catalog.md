# 安装剪辑的内置曲库

状态：draft（2026-12-11 演示机已按本手册装上 20 首的曲库；实验 NAS 上的安装还没做）
更新时间：2026-12-30

## 目的

把 Venus 准备页“配乐”用的内置曲库装到剪辑服务旁边。原曲有版权，只在开发机、演示机和实验 NAS 上用，不进仓库，也不进任何软件包（[`check-no-songs.sh`](../../scripts/check-no-songs.sh)）；仓库里只有清单格式、生成与分析脚本和读取代码。

成功后：

- `GET /api/v1/videocut/catalog` 回答 200，列出曲库里的歌：默认歌在第一，其余按清单里写的顺序，其中固定显示快、中、慢各一首；
- 准备页“选择音乐”列出曲库前 9 首，包含这三首。试听最多 8 秒。

## 前提与风险

- **权限**：开发机的日常账号；演示机要共享开发服务器上能用 Docker 的账号；实验 NAS 上要 root 会话。
- **目标**：
  - 开发机：`<数据卷>/videocut/catalog/`。开发模式下目录里没有 `catalog.json`，或者装的是演示曲库时，剪辑服务会按当前版本写一套程序生成的“演示曲库”（节拍声，见 [`democatalog.go`](../../internal/videocut/app/democatalog.go)）；装真曲库要先删掉这套。
  - 演示机：共享开发服务器（`ssh shokz-dev`）上按[部署并验收 Venus 剪辑中心](demo-videocut-center.md)起的验收容器 `dev-liangjianshu-videocut-demo`，网页在服务器的 18938 端口。容器里的路径与实验 NAS 相同，用 `docker exec` 操作，不需要服务器的 sudo。
  - 实验 NAS：`/srv/a-nas/data/videocut/catalog/`，属主 `a-nas-videocut`。主机名 `a-nas-dev`，使用前按 [SSH 运行手册](bootstrap-experimental-nas-ssh.md)核对指纹。
- **来源**：
  - `配乐原曲与处理结果.zip`（2026-11-25 打包，10 首测试歌，每首一个文件夹，放原曲和 allin1 的 `structure-*.json`）。2026-12-02 用户决定：内测期间先用这 10 首，正式版换成购买了版权的曲目。
  - `V0内置曲库`（2026-11-30 的文件夹）：按分类分五个子文件夹（动感卡点、欢快愉悦、轻松舒缓、自然清新、情绪氛围），共 18 个 mp3，其中 Jingle Bells in Wonderland 在轻松舒缓和自然清新里各一份、内容相同，去重后 17 首。只有原曲，没有 `structure-*.json`，要先按第 2 步分析。
  - 2026-12-11 用户决定的曲库见下方“当前歌单”：旧的 10 首留 6 首（去掉 Fire 和没人用的 3 首），加 V0 的 14 首，正好到上限 20 首；“情绪氛围”归到“静谧”，Jingle Bells in Wonderland 归到“轻松”。
- **风险**：只改曲库目录，不动作品数据。清单不合格时，剪辑服务照常启动，但不提供曲库（`catalog_unavailable`），新作品没有默认配乐。换掉的歌对已有作品的影响见“回滚或恢复”。
- **资源**：第 2 步每首歌起一个配乐分析 Worker。2026-12-11 在共享开发服务器上用 8 个线程，85 到 262 秒的歌每首 3 到 12 分钟，峰值 1.5 到 2.6 GiB；17 首约 1 小时 40 分。
- **FLAC 与变码率 MP3**：2026-12-30 之前的剪辑服务把原文件直接发给浏览器，Safari 会从差几秒到二十秒的位置开始放，成片听起来不卡点（[调查](../investigations/2026-12-30-venus-song-seek-in-safari.md)）。装到这样的旧版上，先把这些歌转成 `+faststart` 的 M4A 再生成曲库目录（开头对齐原曲，拍点不用重新分析）；软件退回旧版时同样要换。修复之后的版本不用转，任何格式都可以；每首不是 M4A 或 WAV 的歌，第一次有人听时会在 `videocut/catalog-playback/` 多出一份约每分钟 10 MB 的副本，20 首约 0.8 GB。
- **停止条件**：分析、生成脚本报错；或者重启后日志出现 `the song catalog is not served`。

## 步骤

1. **准备歌单与歌**。在开发机上建一个“歌曲目录”，每首歌一个文件夹，放原曲和它的 `structure-*.json`：
   - 压缩包里的歌：解开后原样放进来。
   - 已装曲库里要留的歌：从已装的 `catalog.json` 取出它的段落，和原曲放进同一个文件夹（`old/` 是从目标机器拷出来的曲库目录）：

     ```bash
     for id in all-my-days forever fortnight symphony bad-guy stay; do
       mkdir -p "<歌曲目录>/$id"
       jq --arg id "$id" '.songs[] | select(.id == $id) | .structure' old/catalog.json > "<歌曲目录>/$id/structure-$id.json"
       cp old/"$id".* "<歌曲目录>/$id/"
     done
     ```

   - 只有原曲的歌（如 V0 曲库）：平铺放进一个目录，重复的只留一份，按第 2 步分析。
   - 歌单是一个 JSON 文件，逐首写文件夹名、`id`（小写字母、数字和连字符）、标题、分类（`mood`，五类之一）、是否固定显示，固定显示的三首各写一个速度 `fast`、`medium`、`slow`，`default` 写新作品的默认歌（不写就是固定的快歌）。歌单里的顺序就是网页上的顺序，默认歌总在第一；网页只列前 9 首，固定显示的三首要写在前 9 首里。格式见 [`videocut-catalog.py`](../../scripts/videocut-catalog.py) 开头的说明；现在用的歌单见下方“当前歌单”。
   - 完成标准：歌单里有 3 到 20 首，固定显示的正好三首：欢快的快、轻松的中、静谧的慢。
2. **分析只有原曲的歌**（都有 `structure-*.json` 时跳过）。用剪辑服务分析导入歌的同一个 Worker（[配乐分析设计](../architecture/videocut-music.md)），在 x86_64 的 Linux 上做：
   1. 构建配乐分析的运行环境：`scripts/build-videocut-music-runtime.sh <镜像>`，得到 `build/videocut-music-runtime/<id>.tar.gz`（[启用配乐分析](enable-videocut-music.md)第 1 步）。镜像要是带 `python3-venv` 的 Debian 13；共享开发服务器上没有默认的 `anas-ai-dev:trixie` 时，在 `anas-systemd:trixie` 上装 `python3-venv` 即可。编 NATTEN 内存大，共享开发服务器上用 `anas-heavy` 跑。
   2. 按 [`allin1-harmonix-all.json`](../../deploy/models/allin1-harmonix-all.json) 与 [`htdemucs.json`](../../deploy/models/htdemucs.json) 的仓库和版本，从 Hugging Face 下载 8 份 allin1 权重（共约 11 MB）与 htdemucs（约 84 MB），分别放进 `<权重>/allin1/`、`<权重>/demucs/`，逐个核对 SHA-256。
   3. 运行环境里的路径写死在 `/opt/a-nas/videocut-music-runtimes/<id>`，用的是 Debian 13 的 Python，所以在同一个镜像的容器里分析：

      ```bash
      docker run --rm --memory 10g -v "$PWD:/src:ro" -v <权重>:/models:ro -v <原曲目录>:/songs:ro -v <歌曲目录>:/out \
        -v "$PWD/build/videocut-music-runtime/<id>.tar.gz:/rt.tgz:ro" -e HF_HUB_OFFLINE=1 -e MPLCONFIGDIR=/tmp/mpl -e NUMBA_CACHE_DIR=/tmp/numba \
        -e UID_GID="$(id -u):$(id -g)" <镜像> bash -c 'rt=/opt/a-nas/videocut-music-runtimes/<id> && mkdir -p $rt && tar -C $rt -xzf /rt.tgz && cd /src/ai &&
          setpriv --reuid=${UID_GID%:*} --regid=${UID_GID#*:} --clear-groups \
            $rt/bin/python -m eval.videocut_music_structures /songs /out --python $rt/bin/python --threads 8 \
            --allin1 /models/allin1 --allin1-manifest /src/deploy/models/allin1-harmonix-all.json \
            --demucs /models/demucs --demucs-manifest /src/deploy/models/htdemucs.json'
      ```

      容器里 root 只负责把运行环境解到固定路径；分析以宿主上运行命令的账号跑，`<歌曲目录>` 里写出的文件属于这个账号，要重做某一首时删掉它的 `structure-*.json` 重跑即可，不需要 root。
   - 预期：每首一行，写着时长、速度、用时、峰值内存和段落。中途停了重跑同一条命令，已分析的歌会跳过。
   - 某一首分析不了（文件坏了、Worker 出错或 5 分钟内没起来）时，那一行写着 `"error"` 和 Worker 日志的末尾，其余照常分析，最后以非零退出并列出没分析的歌。把它换成好的文件或挪走，再重跑。
   - 原曲目录里有同名不同扩展名的两首（如 `a.mp3` 和 `a.flac`）时，命令一开始就退出并列出它们：结果按歌名存，两首会共用一份。只留一首再跑。
   - 完成标准：每首歌在 `<歌曲目录>` 下有一个文件夹，里面是原曲和 `structure-<歌名>.json`。
3. **生成曲库目录**：

   ```bash
   scripts/videocut-catalog.py <歌曲目录> <歌单.json> <输出目录>
   ```

   - 预期：输出 `<输出目录>/catalog.json: <首数> songs`。输出目录里是 `catalog.json` 和按 `id` 改了名的原曲。脚本用 `ffprobe` 量每首歌的时长，用 `ffmpeg` 量每 0.1 秒的音量（`energy`，成片页的波形，也用来[找副歌](../specs/venus-pick-by-pictures.md#1-三种长度)）。
   - 已装的曲库没有 `energy` 时，成片页的音乐轨显示“波形加载失败”，副歌只按 allin1 的标注，不影响播放和导出。不用重新生成：把目标机器的曲库目录拷出来，运行 `scripts/videocut-catalog.py --energy <曲库目录>` 补上，再按下面的步骤装回去。
   - **先更新剪辑服务，再装带 `energy` 的曲库。** 旧版剪辑服务不认识这一项，会拒绝整份清单（日志里 `the song catalog is not served`）。软件退回旧版时，曲库也要换回没有 `energy` 的备份。
   - **只换顺序或固定显示的歌**，不用重新生成：把目标机器的曲库目录连同原曲整个拷出来，就地改 `catalog.json` 里 `songs` 的顺序和 `pinned`、`tempo`，再把这个目录当作输出目录，按下面的步骤装回去（安装会换掉整个目录，缺了原曲就不提供曲库）。2026-12-30 之前的剪辑服务总把固定显示的三首按快、中、慢提前，所以**先更新剪辑服务，再换清单**：旧版读新清单不会报错，只是顺序不对（下方“当前歌单”会显示成 Fortnight、Symphony、Forever、All My Days）。改成“当前歌单”前四首的命令（`old/` 是拷出来的目录；从 2026-12-11 的清单改起，后面的歌不变）：

     ```bash
     jq --indent 1 '["fortnight", "forever", "symphony", "all-my-days"] as $first
       | .default = "fortnight"
       | .songs |= ([$first[] as $id | .[] | select(.id == $id)] + map(select(.id | IN($first[]) | not)))
       | .songs |= map(if .id == "symphony" then .pinned = true | .tempo = "fast"
                       elif .id == "all-my-days" then .pinned = false | del(.tempo) else . end)' \
       old/catalog.json > old/catalog.json.new && mv old/catalog.json.new old/catalog.json
     ```

4. **装到开发机**：停掉 anas-api，删掉 `<数据卷>/videocut/catalog/` 里的演示曲库，把输出目录里的文件复制进去，再启动 anas-api。
5. **装到演示机**：把输出目录传到共享开发服务器。新曲库先装进旁边的 `catalog.new/`，装完整了才把旧的 `catalog/` 改名成带时间的备份、把新的改名就位；中间任何一步失败，旧曲库原样不动，也不会重启：

   ```bash
   c=dev-liangjianshu-videocut-demo d=/srv/a-nas/data/videocut bak=catalog.bak-$(date +%Y%m%d-%H%M%S)
   tar -C <输出目录> -cf - . | docker exec -i "$c" sh -c "set -e
     rm -rf /tmp/catalog-new $d/catalog.new; mkdir /tmp/catalog-new; tar -xf - -C /tmp/catalog-new
     install -d -o a-nas-videocut -g a-nas-videocut -m 0700 $d/catalog.new
     install -o a-nas-videocut -g a-nas-videocut -m 0600 /tmp/catalog-new/* $d/catalog.new/; rm -rf /tmp/catalog-new
     test -s $d/catalog.new/catalog.json; test ! -e $d/$bak
     mv $d/catalog $d/$bak; mv $d/catalog.new $d/catalog" &&
     docker exec "$c" systemctl restart anas-videocut.service
   ```

   - 备份名带到秒，已存在就停，同一天装两次也不会覆盖或套进上一份备份。
   - 完成标准：`docker exec "$c" journalctl -u anas-videocut.service` 里重启后有 `videocut service ready`，没有 `the song catalog is not served`。
6. **装到实验 NAS**：把输出目录传到 `anas-dev` 的暂存目录，再用 root 装。同第 5 步，先装进 `catalog.new/`，装完整了才把旧曲库改名成备份、把新的改名就位；第一次装时没有旧曲库，也就没有备份：

   ```bash
   new=<暂存目录> bash -c 'set -e
     d=/srv/a-nas/data/videocut bak=catalog.bak-$(date +%Y%m%d-%H%M%S)
     rm -rf "$d/catalog.new"
     install -d -o a-nas-videocut -g a-nas-videocut -m 0700 "$d/catalog.new"
     install -o a-nas-videocut -g a-nas-videocut -m 0600 "$new"/* "$d/catalog.new/"
     test -s "$d/catalog.new/catalog.json"; test ! -e "$d/$bak"
     if [ -e "$d/catalog" ]; then mv "$d/catalog" "$d/$bak"; echo "backup: $d/$bak"; fi
     mv "$d/catalog.new" "$d/catalog"' &&
     systemctl restart anas-videocut.service
   ```

   - 记下输出的备份目录，退回时要用。
   - 完成标准：`journalctl -u anas-videocut.service` 里没有 `the song catalog is not served`。

## 验证

- 浏览器打开准备页，选择音乐列表可滚动，展示曲库前 9 首，曲目不足时按实际数量展示。点试听，有副歌的歌从副歌附近开始播。开发演示曲库使用 9 首 14 小节的节拍音，不包含授权曲库的录音。
- 新建项目选用曲库音乐时，准备页列出三种成片长度（[规则](../specs/venus-pick-by-pictures.md#1-三种长度)），音乐槽和导出用实际剪的那一段。无副歌标注时试听中间 8 秒，临近结尾的副歌只播到曲终。2026-12-25 之前生成的作品仍剪整首，导出要 FFmpeg Worker 支持最长 480 秒。
- 每首歌的 8 秒高潮起点要人工听一遍（高潮起点人工核对）。不对的，在歌单里给这首写 `"highlightStart": <秒>`，取 `structure-*.json` 里 `beats` 的某个值，重新执行第 3 步和安装。

## 回滚或恢复

- 删掉曲库目录里的文件并重启：剪辑服务不再提供曲库，已有作品的设置不受影响。开发机下次启动会重新写演示曲库。
- 演示机和实验 NAS 退回换之前的曲库：把现在的 `catalog/` 改名挪开，把第 5 步（演示机，在容器里操作）或第 6 步（实验 NAS，用 root）的备份 `catalog.bak-<时间>/` 改名回 `catalog/`（属主仍为 `a-nas-videocut`），再重启 `anas-videocut.service`。安装中途失败时，`catalog/` 还在就是旧曲库没动，删掉剩下的 `catalog.new/` 即可；`catalog/` 不在时，先把备份改名回去。演示机 2026-12-11 的备份是容器里的 `/srv/a-nas/data/videocut/catalog.bak-20261211-before-v0`（原来的 10 首）。
- 换了曲库以后，作品原来选的歌新曲库里没有的，标成不可用：还没开始生成的，打开准备页会自动换成新曲库的默认歌；已经开始生成的不迁移、也不换歌：上传中、排队中或生成中的生成失败·服务中断，已经出片的配乐播放失败、不能重新导出。换曲库时旧曲库整体删除，不保留旧歌（[换曲库的决定](../decisions/2026-12-11-venus-catalog-replacement.md)）。

## 当前歌单

配乐分五类：动感、欢快、轻松、静谧、自然。固定显示的三首是欢快（快）、轻松（中）、静谧（慢）各一首，剪辑服务读入时会核对（2026-12-02 PRD 更新）。2026-12-11 起演示机装的是下面 20 首（用户决定见“前提与风险”的来源）。旧 10 首的分类是按速度和风格先分的；V0 的分类沿用它的文件夹，“情绪氛围”归“静谧”。试听后再调。2026-12-30 用户决定把 All My Days 从最前面几首挪到第四（卡点没卡准），Symphony 放第三，并接替它做固定的快歌；下表的顺序就是清单里的顺序。

| id | 歌 | 来源 | 分类 | 固定显示 | 有副歌 |
|---|---|---|---|---|---|
| `fortnight` | Fortnight · Taylor Swift, Post Malone | 旧 10 首 | 轻松 | 中（新作品的默认） | 是 |
| `forever` | Forever · keshi | 旧 10 首 | 静谧 | 慢 | 是 |
| `symphony` | Symphony · Forester | 旧 10 首 | 欢快 | 快 | 是 |
| `all-my-days` | All My Days · Forester | 旧 10 首 | 欢快 | | 是 |
| `bad-guy` | bad guy · Billie Eilish | 旧 10 首 | 动感 | | 是 |
| `stay` | STAY · The Kid LAROI, Justin Bieber | 旧 10 首 | 动感 | | 是 |
| `seaside-festival` | Seaside Festival · FASSounds | V0 动感卡点 | 动感 | | 是 |
| `funky-golden-sun` | Funky Golden Sun · Jimit | V0 动感卡点 | 动感 | | 是 |
| `born-to-drive-me-crazy` | Born to Drive Me Crazy（Instrumental）· Lance Conrad | V0 动感卡点 | 动感 | | 是 |
| `lets-swim` | Lets Swim · RA | V0 动感卡点 | 动感 | | 是 |
| `christmas-time-is-here` | Christmas Time is Here · Roie Shpigler | V0 欢快愉悦 | 欢快 | | 否 |
| `christmas-wonderland` | Christmas Wonderland · SPACETRAIN UNLIMITED | V0 欢快愉悦 | 欢快 | | 否 |
| `daida` | Daida · Yoav Shlomov | V0 轻松舒缓 | 轻松 | | 否 |
| `jingle-bells-in-wonderland` | Jingle Bells in Wonderland · Ziv Moran, Roie Shpigler | V0 轻松舒缓 | 轻松 | | 否 |
| `indigo` | Indigo | V0 情绪氛围 | 静谧 | | 是 |
| `iceberg` | Iceberg · Romeo | V0 情绪氛围 | 静谧 | | 否 |
| `mirror` | Mirror · Sean Williams | V0 情绪氛围 | 静谧 | | 否 |
| `ornaments` | Ornaments · Earth Tone | V0 自然清新 | 自然 | | 否 |
| `enchanted-valley` | Enchanted Valley · Roie Shpigler | V0 自然清新 | 自然 | | 否 |
| `return` | Return · Ziv Moran | V0 自然清新 | 自然 | | 否 |

没收进来的，以及原因：

- 旧 10 首里的 Fire（用户 2026-12-11 去掉，它原是中速固定歌和默认歌，由 Fortnight 接替：轻松组里有副歌、试听能从副歌播的只有它）、Alone、you should see me in a crown、Apartment No. 2（演示机上没有作品用过，用户也没有点名留下）。
- V0 里的 In the Neighborhood（只有 44 秒）、Shoot Don’t Talk（测出 78 BPM，按小节卡点太慢，动感组已有 6 首）、When Streams Are Ripe（没有副歌，开头 60 秒基本是前奏）。

## 关联

- 规格：[Venus 开始页与准备页](../specs/venus-start-prepare.md#生成设置)
- 技术设计：[设置与曲库](../architecture/venus-start-prepare.md#3-设置与曲库)
- 决定：[换曲库时，已开始生成的作品怎么办](../decisions/2026-12-11-venus-catalog-replacement.md)
- 代码：[`venuscatalog.go`](../../internal/videocut/domain/venuscatalog.go)（清单校验）、[`venussongs.go`](../../internal/videocut/domain/venussongs.go)（旧导入歌曲区间与高潮起点）、[`app/venussongs.go`](../../internal/videocut/app/venussongs.go)（读取与改设置）、[`videocut-catalog.py`](../../scripts/videocut-catalog.py)（生成曲库目录）、[`videocut_music_structures.py`](../../ai/eval/videocut_music_structures.py)（分析只有原曲的歌）
- 手册：[启用配乐分析](enable-videocut-music.md)（运行环境与权重）、[部署并验收 Venus 剪辑中心](demo-videocut-center.md)（演示机）
- Issue：[#776](https://github.com/zhongwater123/A-NAS/issues/776)

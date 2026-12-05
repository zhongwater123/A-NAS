# 安装剪辑的示例作品

状态：draft（开发机上按程序写的演示示例核对过读取；用真作品取出、装到实验 NAS 还没做）
更新时间：2026-12-05

## 目的

把开始页“示例作品”的时间线、素材列表和预先渲染好的成片装到剪辑服务旁边（[#852](https://github.com/zhongwater123/A-NAS/issues/852) G7）。示例是所有成员共用的一份、只读（[Venus 规格](../specs/venus.md#示例作品)）。原片和成片不进仓库，也不进软件包；仓库里只有读取代码和程序写的演示示例。**部署 Venus 时必须做这一步**，否则示例卡片点进去是空的。

成功后，任何成员：

- `GET /api/v1/videocut/projects/sample/timeline` 回答 200，示例的成片页显示镜头和段落；
- 点镜头能看到灰着的候选（`.../slots/{n}/candidates`）；“添加素材 · 已导入素材”列出示例的视频（`.../assets`）；
- 点“导出”直接下载 `示例.mp4`，不进导出中（`.../export` 回答示例本身，`.../film` 回答成片）。

没装或装得不全时，开始页照常显示示例卡片，上面这几个接口回答 404 `not_found`（用户 12-05 定）。帧、代理片和山景封面等 [#885](https://github.com/zhongwater123/A-NAS/issues/885) 合入后再补，到时这份手册加一步装 `videos/`。

## 前提与风险

- **权限**：开发机的日常账号；实验 NAS 上要 root 会话。
- **来源**：一个用评测素材按 Venus 流程剪好、**导出过**的真作品（#852 第 5 节）。素材要能公开说明来历（仓库是公开的，但原片和成片不进仓库）。
- **和示例记录对上**：开始页的示例卡片写死“示例 · 0:30”、横屏、没有配乐（`app/venus.go` 的 `venusSample()`，归开始页）。选来做示例的作品要**横屏，成片 30 秒左右**；示例的成片页预览不放配乐（示例的设置里没有歌），下载的成片里有配乐。时长或配乐对不上时先问用户，不改 `venusSample()`。
- **目标**：
  - 开发机：`<数据卷>/videocut/sample/`。开发模式下目录里没有示例，或者装的是演示示例（目录里有 `demo` 文件）时，剪辑服务会按当前版本写一套程序生成的“演示示例”（[`demosample.go`](../../internal/videocut/app/demosample.go)，6 段假视频、11 个镜头、成片是不能播的占位文件）；装真示例要先删掉这套。
  - 实验 NAS：`/srv/a-nas/data/videocut/sample/`，属主 `a-nas-videocut`。主机名 `a-nas-dev`，使用前按 [SSH 运行手册](bootstrap-experimental-nas-ssh.md)核对指纹。
- **风险**：只读源作品、只写示例目录，不动别的作品。文件每次请求都重新读，换示例不用重启。`timeline.json` 不合格时读时间线等回答 500，日志里有 `the installed sample is not valid`。
- **停止条件**：第 2 步任何一条查询没有输出；或者验证时出现 `the installed sample is not valid`。

## 步骤

1. 找到源作品的 id：在开始页打开它，地址里 `projects/` 后面那段；或者在 NAS 上查：

   ```bash
   sqlite3 -readonly /srv/a-nas/data/videocut/videocut.db \
     "SELECT id, name, state, film_duration FROM venus_projects WHERE exported_at IS NOT NULL ORDER BY updated_at DESC LIMIT 10"
   ```

   - 按 `exported_at` 挑，不按状态：导出后再编辑，作品仍是 `exported`，但导出的那几列（`exported_at`、`film_size`、`film_duration`）被清掉，`films/ID.mp4` 是编辑前的旧成片，和现在的时间线对不上。
   - 完成标准：作品在这个查询的结果里（`exported_at` 不为空，成片和时间线是同一版），`film_duration` 是 30 秒左右。没有 `sqlite3` 时把 `videocut.db` 拷到开发机上查，别在 NAS 上装东西。
2. 取出三个文件到暂存目录 `<暂存>`（`ID` 换成第 1 步的 id）：

   ```bash
   DB=/srv/a-nas/data/videocut/videocut.db
   sqlite3 -readonly "$DB" "SELECT timeline_json FROM venus_timelines WHERE project_id = 'ID'" > <暂存>/timeline.json
   sqlite3 -readonly "$DB" "SELECT json_object('items', json_group_array(json_object(
       'assetId', asset_id, 'analysis', analysis, 'duration', duration, 'width', width, 'height', height,
       'takenAt', NULLIF(taken_at, ''), 'addedAt', asset_added_at)))
     FROM (SELECT * FROM venus_files WHERE project_id = 'ID' AND asset_id <> '' ORDER BY position)" > <暂存>/videos.json
   cp /srv/a-nas/data/videocut/films/ID.mp4 <暂存>/film.mp4
   ```

   - `timeline.json` 是时间线原样，带每个镜头位的候选；示例只读，里面的撤销、黑名单都不用改。
   - 完成标准：三个文件都不为空；`ffprobe <暂存>/film.mp4` 显示 1080p、30 秒左右。
3. 看目标目录里现有什么，有就先备份（开发机是 `<数据卷>/videocut/sample/`，实验 NAS 是 `/srv/a-nas/data/videocut/sample/`，下面以实验 NAS 为例）：

   ```bash
   SAMPLE=/srv/a-nas/data/videocut/sample
   ls -la "$SAMPLE"
   BACKUP=<暂存>/backup-$(date +%Y%m%d-%H%M%S)
   [ -d "$SAMPLE" ] && mkdir -p "$BACKUP" && cp -a "$SAMPLE"/. "$BACKUP"/
   echo "$BACKUP"
   ```

   - **记下最后一行打出的备份目录**：回滚要用它，换了会话变量就没了。
   - 确认：`ls -la` 列出的是要换掉的那套（没有目录时是第一次装，不用备份）；`ls -la "$BACKUP"` 和它一样。目录里有 `demo` 的是演示示例，不用备份。
4. 装进去，不用重启。每个文件先写成同目录下的临时文件名，再 `mv` 成正式名字，正在看示例的成员不会读到写了一半的文件：

   ```bash
   SAMPLE=/srv/a-nas/data/videocut/sample
   : "${SAMPLE:?}"
   install -d -o a-nas-videocut -g a-nas-videocut -m 0700 "$SAMPLE"
   for f in film.mp4 videos.json timeline.json; do
     install -o a-nas-videocut -g a-nas-videocut -m 0600 <暂存>/$f "$SAMPLE/.$f.new" && mv -f "$SAMPLE/.$f.new" "$SAMPLE/$f"
   done
   rm -f "$SAMPLE/demo"
   ls -la "$SAMPLE"
   ```

   - 每个代码块开头都重新写一遍 `SAMPLE`，不靠上一步留下的变量：换了会话、变量为空时，`: "${SAMPLE:?}"` 让整段停下，不会把文件写到 `/`。
   - 开发机用日常账号照做，`SAMPLE` 换成 `<数据卷>/videocut/sample`，去掉 `install` 的 `-o`、`-g`。
   - 完成标准：目录里正好 `film.mp4`、`videos.json`、`timeline.json` 三个文件，没有 `demo`，也没有留下 `.*.new`；大小和暂存目录里的一样。留着 `demo` 的话，开发机下次启动会把真示例换回演示示例。

## 验证

- 用一个**不是源作品主人**的成员登录，开始页点示例：成片页有镜头和段落，点镜头候选是灰的，改不了；点“导出”立刻下载 `示例.mp4`，能播，开始页示例仍是“已完成”。
- 另一个成员同时打开示例，看到的一样；删掉源作品以后示例不受影响（文件已经拷出来了）。
- `journalctl -u anas-videocut.service` 里没有 `the installed sample is not valid`。

## 回滚或恢复

- **换坏了，恢复上一套**：把第 3 步的备份拷回来，同样先写临时名再 `mv`。`BACKUP` 填第 3 步记下的目录：

  ```bash
  SAMPLE=/srv/a-nas/data/videocut/sample
  BACKUP=<第 3 步记下的目录>
  : "${SAMPLE:?}" "${BACKUP:?}"
  for f in film.mp4 videos.json timeline.json; do
    install -o a-nas-videocut -g a-nas-videocut -m 0600 "$BACKUP/$f" "$SAMPLE/.$f.new" && mv -f "$SAMPLE/.$f.new" "$SAMPLE/$f"
  done
  ```

  - 验证：`cmp "$BACKUP/timeline.json" "$SAMPLE/timeline.json"`（三个文件都比一遍）没有输出；再照上面“验证”打开示例看一遍，日志里没有 `the installed sample is not valid`。
- **第一次装就坏了（没有备份）**：删掉示例目录里的三个文件。示例卡片照常显示，点进去的接口回答 404；开发机下次启动会重新写演示示例。验证：`GET .../projects/sample/timeline` 回答 404，不是 500。
- 换示例照第 2–4 步做，正在看示例的成员点“刷新”就是新的。

## 关联

- 规格：[Venus 示例作品](../specs/venus.md#示例作品)、[成片页](../specs/venus-cut.md)
- 技术设计：[编排 G7 示例作品](../architecture/venus-generate.md#9-示例作品g7)
- 决定：[成片页的决定](../decisions/2026-12-02-venus-cut-page.md#示例作品852-g712-05)
- 代码：[`app/venussample.go`](../../internal/videocut/app/venussample.go)（读取与校验）、[`app/demosample.go`](../../internal/videocut/app/demosample.go)（演示示例）
- 同类手册：[安装剪辑的内置曲库](install-videocut-catalog.md)
- Issue：[#852](https://github.com/zhongwater123/A-NAS/issues/852)、[#709](https://github.com/zhongwater123/A-NAS/issues/709)（D7）

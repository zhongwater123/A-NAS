# 安装剪辑的内置曲库

状态：draft（开发机上已按本手册生成并核对曲库清单；实验 NAS 上的安装还没做）
更新时间：2026-12-11

## 目的

把 Venus 准备页“配乐”用的内置曲库装到剪辑服务旁边。原曲有版权，只在开发机和实验 NAS 上用，不进仓库，也不进任何软件包（[`check-no-songs.sh`](../../scripts/check-no-songs.sh)）；仓库里只有清单格式、生成脚本和读取代码。

成功后：

- `GET /api/v1/videocut/catalog` 回答 200，列出曲库里的歌：固定显示快、中、慢各一首，排在最前；
- 准备页“配乐”显示这三首，“音乐库”按情绪分组列出全部；试听从 15 秒高潮起点播。

## 前提与风险

- **权限**：开发机的日常账号；实验 NAS 上要 root 会话。
- **目标**：
  - 开发机：`<数据卷>/videocut/catalog/`。开发模式下目录里没有 `catalog.json`，或者装的是演示曲库时，剪辑服务会按当前版本写一套程序生成的“演示曲库”（节拍声，见 [`democatalog.go`](../../internal/videocut/app/democatalog.go)）；装真曲库按下文把这套移到回滚位置。
  - 实验 NAS：`/srv/a-nas/data/videocut/catalog/`，属主 `a-nas-videocut`。主机名 `a-nas-dev`，使用前按 [SSH 运行手册](bootstrap-experimental-nas-ssh.md)核对指纹。
- **来源**：`配乐原曲与处理结果.zip`（2026-11-25 打包，10 首测试歌，每首一个文件夹，放原曲和 allin1 的 `structure-*.json`）。2026-12-02 用户决定：内测期间先用这 10 首，正式版换成购买了版权的曲目。2026-12-11 定：本版本继续用这 10 首，不换正式授权曲库，也不下架曲目（[决定记录](../decisions/2026-12-11-venus-retired-songs.md)）；换正式曲库是以后版本的事。
- **风险**：更换的是活动曲库目录。剪辑服务会把音频及段落、拍点分析一起留在同一数据卷的私有 `catalog-archive/batch-*/<曲目 ID>/` 中。归档目前不自动回收，也没有总量上限，预留新增曲目的空间。启动时会核验已归档和当前曲库的音频哈希，归档越大，核验耗时越长。同一 ID 的音频、时长或分析有变化时，整版活动歌单拒绝启用。以后换成正式授权曲库时，使用一套新的曲目 ID，不复用测试曲库的 ID。
- **停止条件**：生成脚本报错，或重启后日志出现 `the song catalog is not served`。按下文回滚活动歌单，同时保留曲目归档。
- **首次升级**：开始归档前先用发布记录和原授权曲库包核对既有作品曾用的曲目 ID、音频和拍点。旧作品没有保存原音频哈希，同一 ID 如果历史上换过同长的音频，服务无法据现存时长区分。遇到冲突先按下文处理原版与新 ID。停止同一数据卷上的剪辑服务，备份当前活动曲库，把已核验的原版授权曲库放到 `catalog/`，再以新版本启动剪辑服务并完成首次归档。在数据卷上按旧曲目 ID 核对 `catalog-archive/batch-*/<曲目 ID>/song.json` 和对应原音频，再开始换库。

## 步骤

1. 在开发机上解开压缩包，准备歌单。
   - 歌单是一个 JSON 文件，逐首写文件夹名、`id`（小写字母、数字和连字符）、标题、分类（`mood`，五类之一）、是否固定显示，固定显示的三首各写一个速度 `fast`、`medium`、`slow`。格式见脚本开头的说明；2026-12-02 用的歌单见下方“当前歌单”。
   - 完成标准：歌单里有 10 到 20 首，固定显示的正好三首。
2. 生成曲库目录：

   ```bash
   scripts/videocut-catalog.py <解开的目录>/配乐原曲与处理结果 <歌单.json> <输出目录>
   ```

   - 预期：输出 `<输出目录>/catalog.json: 10 songs`。输出目录里是 `catalog.json` 和按 `id` 改了名的原曲。脚本用 `ffprobe` 量每首歌的时长，并在清单写入原音频的 SHA-256。启用前会对照源校验值验证复制到 NAS 的音频，确认完整后才整批发布新增归档。旧清单可能没有 `sha256` 字段，首次归档前按原版权授权包重新生成当前曲库，或将暂存目录中的音频逐一与可信原包核对。
3. 在开发机停掉 `anas-api`，在实验 NAS 停掉 `anas-videocut.service`。核对目标数据卷已挂载，并为现有 `catalog/` 准备同一数据卷上的回滚位置。曾启用曲目的 `catalog-archive/` 也应纳入授权范围内的备份。
4. 将生成的清单和原音频先复制到同一数据卷的空暂存目录。实验 NAS 上把目录设为 `a-nas-videocut` 所有、权限 `0700`，目录中的文件权限 `0600`。将旧 `catalog/` 移到回滚位置，再把暂存目录移成 `catalog/`。启动对应的服务。
   - 日志没有 `the song catalog is not served`，并且目录接口返回 200，才算切换完成。
   - 同一 ID 可以修改展示标题、分类或试听位置。更换音频、时长、节拍或段落分析要用新 ID；原 ID 留给旧作品。

## 验证

- 打开准备页看三首固定歌和按情绪分组的曲目。新歌单去掉了曲目时（本版本不会），确认它们不再列出。试听 15 秒，并人工确认从正确的高潮位置开始。起点需要调整时，在歌单中将 `highlightStart` 改为对应分析中 `beats` 的拍点，重新生成并安装。
- 开始生成过的旧作品继续使用原配乐。任选一部旧成片预览和再次导出，核对原曲、切点和总时长。换库去掉曲目时，曾选这些歌、但未开始生成的草稿，打开准备页后改用当前曲库的默认歌，并显示提示。
- 检查新增曲目的原音频和分析已出现在 `catalog-archive/batch-*/<曲目 ID>/`。归档仅随数据卷迁移，始终使用原曲库的授权与权限。

## 回滚或恢复

- 活动歌单启用失败时，停服务，把失败的 `catalog/` 移到暂存处，将回滚目录移回 `catalog/` 后重启。核对目录接口及旧作预览。
- 降级到归档功能之前的服务时，一并恢复升级前的活动曲库目录。旧服务使用严格解析，带 `sha256` 的 `catalog.json` 会被整版拒绝。
- 旧作品缺少原曲时，取出该 ID 对应的**原版权授权包**。若当前曲库内同 ID 的音频与 `song.json` 的 `sha256` 一致，服务启动时会自动补回并记录日志。否则先用哈希核对原音频，再按原属主和权限补回。分析损坏时从同一授权包恢复归档元数据，然后重启。
- 查询某 ID 还有没有作品在用时，用 `sqlite3 -readonly /srv/a-nas/data/videocut/videocut.db`，将查询里的 `song-id` 替换成曲目 ID。这个查询只核对作品设置，不能作为删除归档的依据。

  ```sql
  SELECT id FROM venus_projects
  WHERE json_extract(settings_json, '$.song.source') = 'builtin'
    AND json_extract(settings_json, '$.song.id') = 'song-id';
  ```
- 若整个保留目录缺失，维护窗口中先保存当前活动曲库，再临时装入包含缺失曲目的原版授权曲库。启动服务生成保留目录并核对 ID 后，停服务、恢复当前活动曲库、再启动。若历史上曾将不同音频或分析复用为同一 ID，首次归档前须根据原包和验收记录核对既有作品所用版本，给后来的版本分配新 ID。只靠旧作品保存的时长只能识别一部分历史冲突。遇到已有归档与旧作品时长不符，先备份并确定受影响作品与各自原版，按运维迁移处理，避免替换其他旧作品正在使用的归档。
- 临时下线活动曲库时先停服务，移走 `catalog/` 后重启。已经保留的歌曲仍可供已开始的作品使用。开发模式下次启动可能生成演示歌单。

## 当前歌单

配乐分五类：动感、欢快、轻松、静谧、自然。固定显示的三首依次是欢快（快）、轻松（中）、静谧（慢），剪辑服务读入时会核对（2026-12-02 PRD 更新）。各首的分类是按速度和风格先分的，试听后再调：

| id | 歌 | 分类 | 固定显示 |
|---|---|---|---|
| `all-my-days` | All My Days · Forester | 欢快 | 快 |
| `fire` | Fire · Gavin DeGraw | 轻松 | 中（新作品的默认） |
| `forever` | Forever · keshi | 静谧 | 慢 |
| `symphony` | Symphony · Forester | 欢快 | |
| `bad-guy` | bad guy · Billie Eilish | 动感 | |
| `stay` | STAY · The Kid LAROI, Justin Bieber | 动感 | |
| `alone` | Alone · Lynnic, ItsArius, Dinia | 动感 | |
| `crown` | you should see me in a crown · Billie Eilish | 静谧 | |
| `fortnight` | Fortnight · Taylor Swift, Post Malone | 轻松 | |
| `apartment-no-2` | Apartment No. 2 · Ivy Adara, DallasK, Jae Green | 自然 | |

## 关联

- 规格：[Venus 开始页与准备页](../specs/venus-start-prepare.md#生成设置)
- 技术设计：[设置与曲库](../architecture/venus-start-prepare.md#3-设置与曲库)
- 代码：[`venuscatalog.go`](../../internal/videocut/domain/venuscatalog.go)（清单校验）、[`venussongs.go`](../../internal/videocut/domain/venussongs.go)（主歌加副歌区间与高潮起点）、[`app/venussongs.go`](../../internal/videocut/app/venussongs.go)（读取与改设置）
- 归档：[启动、回填与写入](../../internal/videocut/app/venuscatalogarchive.go)、[兼容回归](../../internal/videocut/app/venuscatalogarchive_test.go)、[演示曲库](../../internal/videocut/app/democatalog.go)
- Issue：[#776](https://github.com/zhongwater123/A-NAS/issues/776)

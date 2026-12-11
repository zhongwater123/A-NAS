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
  - 开发机：`<数据卷>/videocut/catalog/`。开发模式下目录里没有 `catalog.json`，或者装的是演示曲库时，剪辑服务会按当前版本写一套程序生成的“演示曲库”（节拍声，见 [`democatalog.go`](../../internal/videocut/app/democatalog.go)）；装真曲库要先删掉这套。
  - 实验 NAS：`/srv/a-nas/data/videocut/catalog/`，属主 `a-nas-videocut`。主机名 `a-nas-dev`，使用前按 [SSH 运行手册](bootstrap-experimental-nas-ssh.md)核对指纹。
- **来源**：`配乐原曲与处理结果.zip`（2026-11-25 打包，10 首测试歌，每首一个文件夹，放原曲和 allin1 的 `structure-*.json`）。2026-12-02 用户决定：内测期间先用这 10 首，正式版换成购买了版权的曲目。
- **风险**：只改曲库目录，不动作品数据。清单不合格时，剪辑服务照常启动，但不提供曲库（`catalog_unavailable`），新作品没有默认配乐。
- **停止条件**：生成脚本报错；或者重启后日志出现 `the song catalog is not served`。

## 步骤

1. 在开发机上解开压缩包，准备歌单。
   - 歌单是一个 JSON 文件，逐首写文件夹名、`id`（小写字母、数字和连字符）、标题、分类（`mood`，五类之一）、是否固定显示，固定显示的三首各写一个速度 `fast`、`medium`、`slow`。格式见脚本开头的说明；2026-12-02 用的歌单见下方“当前歌单”。
   - 完成标准：歌单里有 10 到 20 首，固定显示的正好三首。
2. 生成曲库目录：

   ```bash
   scripts/videocut-catalog.py <解开的目录>/配乐原曲与处理结果 <歌单.json> <输出目录>
   ```

   - 预期：输出 `<输出目录>/catalog.json: 10 songs`。输出目录里是 `catalog.json` 和按 `id` 改了名的原曲。脚本用 `ffprobe` 量每首歌的时长。
3. 开发机：停掉 anas-api，删掉 `<数据卷>/videocut/catalog/` 里的演示曲库，把输出目录里的文件复制进去，再启动 anas-api。
4. 实验 NAS：把输出目录传到 `anas-dev` 的暂存目录，再用 root 装进去并重启剪辑服务：

   ```bash
   install -d -o a-nas-videocut -g a-nas-videocut -m 0700 /srv/a-nas/data/videocut/catalog
   install -o a-nas-videocut -g a-nas-videocut -m 0600 <暂存目录>/* /srv/a-nas/data/videocut/catalog/
   systemctl restart anas-videocut.service
   ```

   - 完成标准：`journalctl -u anas-videocut.service` 里没有 `the song catalog is not served`。

## 验证

- 浏览器打开准备页，“配乐”显示三首固定歌；点“音乐库”按情绪分组；点试听，从副歌附近开始播。
- 每首歌的 15 秒高潮起点要人工听一遍（高潮起点人工核对）。不对的，在歌单里给这首写 `"highlightStart": <秒>`，取 `structure-*.json` 里 `beats` 的某个值，重新执行第 2 步和安装。

## 回滚或恢复

- 删掉曲库目录里的文件并重启：剪辑服务不再提供曲库，已有作品的设置不受影响。开发机下次启动会重新写演示曲库。
- 换了曲库以后，作品原来选的歌新曲库里没有的，标成不可用：还没开始生成的，打开准备页会自动换成新曲库的默认歌；已经开始生成的不迁移、也不换歌：上传中、排队中或生成中的生成失败·服务中断，已经出片的配乐播放失败、不能重新导出。换曲库时旧曲库整体删除，不保留旧歌（[换曲库的决定](../decisions/2026-12-11-venus-catalog-replacement.md)）。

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
- 决定：[换曲库时，已开始生成的作品怎么办](../decisions/2026-12-11-venus-catalog-replacement.md)
- 代码：[`venuscatalog.go`](../../internal/videocut/domain/venuscatalog.go)（清单校验）、[`venussongs.go`](../../internal/videocut/domain/venussongs.go)（主歌加副歌区间与高潮起点）、[`app/venussongs.go`](../../internal/videocut/app/venussongs.go)（读取与改设置）
- Issue：[#776](https://github.com/zhongwater123/A-NAS/issues/776)

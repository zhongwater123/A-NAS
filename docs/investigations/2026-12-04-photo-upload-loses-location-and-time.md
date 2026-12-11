# 相册上传后的照片没有位置或拍摄时间

状态：resolved
更新时间：2026-12-09

## 症状与影响

成员用手机网页往相册上传有定位、有时间的照片，存进去以后地点里没有它、时间线把它排在上传那天；不是每张都这样，且安卓和 iPhone 表现不同。最初怀疑上传接口改坏了文件。

## 最小复现

1. 用安卓手机（小米、OPPO 等）在浏览器里打开相册，从系统的照片选择器选一张开着定位拍的照片上传。
2. 照片详情没有位置，地点里也没有它；拍摄时间正常。
3. 上传一张修图 App（如醒图）导出的图、截图或微信保存的图：时间线把它排在上传当天。

## 观察事实

- 相册按字节哈希保存原图，上传接口不改写字节：11 张真实原图（小米、OPPO、iPhone、醒图、insta360、荣耀、大疆等，最大 17 MB）按网页端的 8 MiB 分块走 tus 接口，能导入的 9 张下载回来 SHA-256 与源文件一致；另 2 张是动态照片，测试环境没有 ffmpeg，导入失败，但数据已完整收齐。这一组验证覆盖 NAS 收到字节之后的传输。
- OPPO Find X8 真机对照：同一张照片经系统相册分享得到的文件有坐标，经手机浏览器选图上传到局域网测试服务得到的文件均为 9,790,355 字节。两份文件逐字节比较只有 49 个字节不同，全部位于 EXIF GPS 标签，且在网页上传的文件中变为零。
- 实验 NAS 内部测试图库 1894 张图片逐张比对（Pillow 独立读 EXIF，与 NAS 接口给出的拍摄时间、位置对照）：
  - 安卓 164 张，152 张的 GPS 目录还在，但纬度、经度、高度都是 0/0、参照字符和 GPS 日期全是零字节，0 张保留真实坐标；它们的拍摄时间全部完好。
  - iPhone 1432 张，1247 张有真实坐标；没有坐标的多是保存下来的转发图、文件名是哈希的图，GPS 目录整个不存在。
  - NAS 没读出时间的 165 张中，148 张没有相机信息（截图、转发图），文件里本来就没有拍摄时间；4 张有别的时间字段：醒图只写 IFD0 的 `DateTime`，insta360 把 `DateTimeOriginal` 写成 `2024-06-13 14:20:12`（横杠，imagemeta 不认）。
- 读拍摄时间的 `imagerender.ReadEXIF` 只看 `DateTimeOriginal`，读不到就按导入时间排序。
- `/photos/assets/{id}/metadata` 对安卓照片返回的 `exif` 整段缺失：imagemeta 把全零的 GPS 日期读成年份 -1 的时间，`encoding/json` 拒绝编码 0–9999 年以外的时间，三个目录一起编码时整体失败，相机、曝光、拍摄时间跟着丢了。

## 假设

| 假设 | 验证方法 | 结果 |
|---|---|---|
| 上传接口（tus）改写或截断了文件 | 真实原图按 8 MiB 分块走 tus 接口，比较下载回来的 SHA-256 | 否：字节未变，问题在文件进浏览器之前或 NAS 读的方式 |
| 安卓相机拍照时没定位 | 看 GPS 目录的形态：没定位的相机（大疆、尼康）写 0/1 坐标或只有版本号，参照字符正常 | 否：安卓照片是 0/0 与全零字节，是系统抹掉的特征 |
| 安卓系统在把照片交给浏览器前抹掉位置 | 同一批照片时间完好、只有 GPS 被整体置零；全零的标签都在 AOSP MediaProvider 的 `RedactionUtils.REDACTED_EXIF_TAGS` 里，`FuseDaemon.cpp` 的 `do_read_with_redaction` 正是把这些字节换成零返回；Android 文档写明没有 `ACCESS_MEDIA_LOCATION` 的应用读到的位置被隐藏；Chrome 安卓版的清单没有声明这个权限，`SelectFileDialog.java` 也不调用 `setRequireOriginal`（Chromium main `ee3673f1`） | OPPO 真机对照确认两条路径交付的 GPS 字节不同，具体执行清零的组件未定位 |
| NAS 读时间的字段太少 | 找“文件里有某种时间、NAS 没读到”的照片 | 是，4 张；另有 148 张只能靠文件名 |

## 根因

两件不相关的事：

1. 位置：受测 OPPO 的浏览器选图路径交付了 GPS 被清零的文件。仅凭 NAS 收到的文件，可以提示位置可能已移除，无法确定由谁移除，也无法恢复原坐标。
2. 时间：相册只认 `DateTimeOriginal`；修图 App 只留 IFD0 的 `DateTime`，截图和聊天保存图只在文件名里有时间。

另有一个放大症状的缺陷：被抹掉的 GPS 让 `/metadata` 的整段 EXIF 编码失败。

## 修复与回归证据

- 修复：`imagerender.ReadPictureEXIF` 依次读 `DateTimeOriginal`、`DateTimeDigitized`、IFD0 `DateTime`，并识别被抹掉的 GPS（坐标 0 且 GPS 日期全零）；`photos.takenAtFromName` 在没有 EXIF 时间时读文件名；导入时把被抹掉的位置记在 `objects.location_removed`（迁移 25），照片带 `locationRemoved`，上传完成提示与详情说明收到的文件缺少可用坐标和保留位置的办法；`/metadata` 逐个目录编码。
- 测试：`internal/photos/exiftime_test.go` 覆盖三种 EXIF 时间、带偏移、文件名的几种写法、不存在的日期与未来时间、被抹掉的 GPS、没定位的相机、正常坐标；`TestLocationRemovedMigrationRoundTrips`；`web/src/photos/PhotosPanel.test.tsx` 的上传提示与详情。
- 判定规则在上述 1894 张上的结果：153 张被识别（安卓 152 张，另 1 张没有品牌信息、GPS 同样全零），iPhone、大疆、尼康、佳能 0 误报；用改动前的读法离线重算，拍摄时间与 NAS 当时返回的 1894/1894 一致，新代码多读出 14 张（3 张取自其他 EXIF 字段，11 张取自文件名），`/metadata` 能编码的从 1739 张增至 1892 张。

## 后续工作

- 修复前导入的照片没有 `locationRemoved`，也不会补上文件名时间；需要时另做一次读原图的回填。
- 安卓新版照片选择器据报道会加一个“分享位置”开关；上线后在真机上确认浏览器能否拿到位置，并更新提示文案。
- 网页端拿不回位置；原生 App 要申请 `ACCESS_MEDIA_LOCATION` 并调用 `MediaStore.setRequireOriginal` 才能读到原始位置。

## 关联

- 规格：[相册规格 · 拍摄时间与位置的来源](../specs/photo-library.md#拍摄时间与位置的来源)
- ADR：不涉及
- 运行手册：不涉及

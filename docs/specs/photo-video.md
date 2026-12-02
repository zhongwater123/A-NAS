# 相册视频

状态：implemented
更新时间：2026-10-20

## 目标

家庭成员可以把手机和相机拍的视频与照片放在同一个相册里：上传后在时间线和相册中按拍摄时间与照片排在一起，在查看器中播放，并像照片一样下载、加入相册、复制到共享图库、移到回收站和恢复。视频暂不参与任何本地 AI 功能，只由相册承载。

照片资产、图库、相册与授权规则仍以[相册规格](photo-library.md)为准，实况照片与动态照片仍以[动态照片规格](photo-motion.md)为准；本规格只描述普通视频。界面细节见[相册界面](photo-gallery-ui.md#视频2026-10-19)，实现边界见[相册技术设计](../architecture/photo-library.md#视频)。

## 已确认

- 相册开放视频，图库与相册可以放视频（[决定](../decisions/2026-10-19-videos-in-the-photo-library.md)）。
- 视频暂不参与任何 AI 功能，只由相册承载（[决定](../decisions/2026-10-19-videos-in-the-photo-library.md)）。
- 侧栏的“照片”改名“图库”，因为其中也有视频（[决定](../decisions/2026-10-20-library-sidebar-name.md)，见[相册界面](photo-gallery-ui.md#视频2026-10-19)）。

## 实现时的决定

以下是实现时选择的默认做法，用户可以改；是否保留见[决定记录](../decisions/2026-10-20-photo-video-defaults.md)：

- **一段视频是一个照片资产**：与照片使用同一套稳定资源 ID、Policy、回收站、复制、相册、用户标签和重复组；不另设“视频库”。
- **格式**：MP4、MOV、M4V、3GP（ISO 媒体文件与 QuickTime），MKV 与 WebM，AVI，以及摄像机的 MTS/M2TS。服务端按文件头识别容器，再由隔离的 FFmpeg Worker 读取，必须有可读的视频轨、时长大于 0、画面不超过照片的像素上限。GIF、AVIF 与 Canon CR3 不按视频导入。
- **单文件上限 4 GiB**（照片仍为 256 MiB），约为 iPhone 4K 视频 10 分钟。网页上传经断点续传送达，断网后从断点接着传（[相册规格 · 断点续传](photo-library.md#断点续传)）。
- **封面**：在第 `min(时长 / 10, 1)` 秒取一帧，转正后作为网格缩略图与查看器封面；片头常见的黑场因此多半被跳过。传输流等没有索引的容器在该处取不到画面时改取第一帧。
- **拍摄时间**：优先读 QuickTime 的 `com.apple.quicktime.creationdate`（iPhone 写入，带时区），其次读容器的 `creation_time`（UTC）；1970 年以前或缺失时按导入时间排序。AVI 与 MTS 通常没有这两项。不读取视频里的位置。
- **播放**：浏览器能直接解码的原件直接播放，拖动由浏览器按范围读取；浏览器解不了封装（AVI、MTS 等）或编码时，由 FFmpeg Worker 实时转换为 H.264/AAC 的分段 MP4：画面编码浏览器能解的只转封装，否则转码为最高 1080p。转换的视频拖动到尚未转换的位置时从那里重新开始转换。原件直接播放失败时改为转码再试一次。不保存转换结果。
- **单独上传的 MOV**：带 Apple 实况标识、且图库里有正在等它的实况照片时，照旧补上实况视频（[补传视频](photo-motion.md#补传视频)）；否则作为普通视频加入图库。以前这种 MOV 会被拒绝并提示拖到对应的图库。
- **计数**：时间线顶栏与月份写“2 张照片 · 3 个视频”，没有视频时仍写“N 张照片”“N 张”；永久删除确认、恢复提示与加入相册对话框按选中的内容写照片和视频的数目。其他提示仍以“张”计。
- **幻灯片只放照片**，跳过视频；从视频打开幻灯片时从它之后的照片开始，视图里只有视频时直接回到查看器。
- **AI 助手看不到视频**：它的时间线、相册、标签、搜索与详情读取都不包含视频，计数也不包含；交给模型看的画面（`/view`）只有照片才有。[剪辑中心](videocut-center.md)的后台规划把成员剪辑项目里视频的文字描述交给成员的 VNAS，规划进程里没有看图与看视频的工具（[ADR 0038](../adr/0038-keep-montage-media-in-the-photo-library.md)）。
- **剪辑分析**：成员把视频交给[剪辑中心](videocut-center.md)后，相册只为这些视频算窗口向量、卡片、画质与卡片描述，存在 Catalog，按内容对象跨项目复用；成员在等它，所以有人在用相册时也照常进行，内存不足或设备上其他工作被拖住时才让路（[门控与三类工作](../architecture/photo-ai.md#门控与三类工作)）。没交给剪辑中心的视频照旧不分析（[ADR 0038](../adr/0038-keep-montage-media-in-the-photo-library.md) 决定 4）。

## 非目标

- 视频内容分析：不生成向量、不做物体检测、人脸与宠物识别，不进入 AI 聚合、找相似、以图搜图与人物，也不进入 AI 整理进度。剪辑分析（上一节）只供剪辑中心使用，不进这些功能。
- 剪辑、旋转、更换封面、调整播放速度、字幕与音轨选择。
- 保存转码副本、预先转码或按画质选择清晰度。
- 超过 4 GiB 的单个文件。
- 视频位置与地图；HDR 视频转码时不做色调映射。

## 场景

### 上传手机视频

- Given：成员有权向一个图库添加内容。
- When：成员把一段 iPhone 拍的 MOV（或安卓的 MP4）拖进相册窗口，或在上传对话框中选择它。
- Then：上传队列与网格中出现这段视频及其进度，网格显示浏览器能解码的第一帧；原件完整写入受管存储并通过 FFmpeg Worker 校验后，视频以照片资产出现在拍摄时间所在的位置，网格上是封面帧与“▶ 时长”标记，竖拍的视频按竖排显示。上传请求不等待封面生成。

### 浏览与播放

- Given：图库中有一段视频。
- When：成员在网格中打开它。
- Then：查看器显示封面并开始播放（浏览器拒绝自动播放时显示播放按钮）；控制条提供播放/暂停、进度与拖动、已缓冲范围、音量与静音、全屏，空格键播放或暂停，M 静音，F 全屏，左右方向键仍切换上一项与下一项。查看器不提供缩放和找相似；信息栏显示时长、分辨率、大小与格式，不显示人物。

### 播放浏览器不能直接解码的视频

- Given：一段摄像机拍的 MTS，或浏览器不支持 HEVC 时的一段 iPhone HEVC 视频。
- When：成员打开它。
- Then：播放器向相册服务说明浏览器能解码的格式，相册服务决定转封装或转码，播放器读取转换后的流；控制条照常显示完整时长，并标出“转换播放”或“转码播放”，拖到尚未转换的位置时从那里重新开始转换。

### 下载、复制、相册与回收站

- Given：一段视频照片资产。
- When：成员下载它、把它加入相册、复制到共享图库或移到回收站。
- Then：下载得到原件；加入同一图库的相册时引用同一资产，加入另一图库的相册时先复制；回收站与恢复规则与照片相同，彻底删除最后一个引用后回收原件与封面。

### 单独上传实况照片的 MOV

- Given：图库中有一张只上传了静态画面的实况照片。
- When：成员单独上传它的 MOV。
- Then：照片补上实况视频，图库里不多出一段视频；没有正在等这段 MOV 的照片时，它作为普通视频加入图库。信息栏里的“上传视频”按钮仍只补这张照片，补不上时如实报错。

### 搜索

- Given：图库中有名为“生日蛋糕.mp4”的视频，并打了用户标签“生日”。
- When：成员搜索“生日”。
- Then：视频作为名称或用户标签匹配出现在结果最前面；视频不按画面相似度排序，也不计入“还有 N 张尚未识别完”。

### 视频不参与 AI

- Given：本地 AI 正在整理图库。
- When：图库中加入视频。
- Then：视频只生成封面，从不进入向量、物体检测、人脸或宠物任务，AI 整理进度的总数不包含视频；AI 聚合、人物与宠物、找相似和以图搜图从不出现视频；AI 助手读不到视频。

## 边界与失败

- FFmpeg Worker 不可用时上传视频返回 `media_unavailable`，原件不保存；文件头像视频但 Worker 读不出视频轨时返回 `unsupported_media_type`。
- 封面生成失败时网格显示胶片占位，查看器仍可播放与下载。
- 同时最多两路转换播放；第三路等待片刻后返回 `media_busy`，播放器提示稍后再试。直接播放原件不占用转换名额。
- 播放与上传请求（包括在查看器里暂停的转换流）持续期间，后台 AI 视为前台正在使用，不领取新任务；请求结束后照常计时 5 分钟。
- 转码失败时查看器写“视频暂时无法播放”和原因，并提供“下载原件”。
- 播放、封面与下载每次请求都重新做资产授权。转换流由请求持有：浏览器断开即停止 FFmpeg。
- 回滚到不认识视频的版本前，需要先彻底删除视频资产，再降级 Catalog（见[相册技术设计](../architecture/photo-library.md#视频)）。

## 验收证据

- 服务端：[视频导入、封面、AI 排除与助手不可见](../../internal/photos/video_test.go)，[播放决定、容器识别与转换名额](../../internal/photos/videoplay_test.go)，[接口与权限](../../internal/photosapi/video_test.go)，[OpenAPI 契约](../../internal/httpapi/openapi_test.go)，[进行中的请求让 AI 等待](../../internal/photoservice/gate_test.go)。
- 真实编解码：[`TestRealVideoCodecs`](../../internal/photos/videocodecs_test.go) 用 FFmpeg 生成 MP4、带旋转的 MOV、MKV、MJPEG AVI 与 MPEG-TS，走完导入、缩略图、封面与转换流；2026-10-19 在 `anas-ffmpeg-dev:trixie`（FFmpeg 7.1）中通过。
- 前端：[上传分组](../../web/src/photos/uploadGroups.test.ts)、[相册窗口的上传、网格、播放与回退](../../web/src/photos/PhotosPanel.test.tsx)、[幻灯片跳过视频](../../web/src/photos/Slideshow.test.tsx)。
- 本地浏览器检查（2026-10-19，开发模式产品服务 + 真实 FFmpeg，Chromium 无 HEVC）：H.264 MP4 与竖拍 MOV 直接播放并拖动；HEVC 与 MJPEG AVI 转码播放，MTS 转封装播放；2 分 30 秒的 AVI 拖到未转换处时从 49.979 秒重新转换；拖入上传、按名称搜索、计数与信息栏。

## 关联

- 规格：[相册](photo-library.md)、[动态照片](photo-motion.md)、[相册界面](photo-gallery-ui.md)
- 架构：[相册技术设计](../architecture/photo-library.md#视频)
- ADR：[受管图库](../adr/0006-use-a-managed-photo-library.md)、[相册服务身份](../adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md)、[FFmpeg Worker 经文件代理](../adr/0017-run-the-media-center-through-the-file-broker.md)
- 代码：[视频导入与播放](../../internal/photos/video.go)、[导入与上传](../../internal/photos/assets.go)、[容器识别](../../internal/photos/objects.go)、[接口](../../internal/photosapi/video.go)、[播放器](../../web/src/photos/VideoPlayer.tsx)、[上传队列](../../web/src/photos/uploads.tsx)

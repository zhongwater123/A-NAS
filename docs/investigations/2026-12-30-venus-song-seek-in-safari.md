# 成片在 Safari 里“一下卡点一下不卡点”：配乐从错的位置开始放

状态：resolved（演示机与实验 NAS 还没装上修复）
更新时间：2026-12-30

## 症状与影响

同一个作品，有时画面切换踩在拍上，有时不在；换歌、重剪都没有规律。成片页的预览和准备页的试听受影响，导出的成片不受影响。

时间线里的切点没有错。成片页从歌的中间开始放，要先设 `audio.currentTime`；Safari 对一部分格式找不准位置，放出来的声音早或晚了几秒到二十秒，而 `currentTime` 仍显示目标位置，网页察觉不到。画面按 `currentTime` 走，于是和听到的拍子对不上。

## 最小复现

1. 用程序生成 240 秒的立体声（有响有静的噪声，每一段都不同），用 FFmpeg 编成各种格式。不要用真实歌曲。
2. 起一个支持 Range 的本机服务（`http.ServeContent`），响应头与剪辑服务相同。
3. 在 WKWebView（与 Safari 同一内核，`mediaTypesRequiringUserActionForPlayback` 设为空）里放 `<audio>`，做完跳转后播放，用 Web Audio 录下 0.6 秒。
4. 把录到的前 0.5 秒与原声做归一化互相关，得到实际位置，减去 `currentTime`。

**录音要在跳转之后才接上。** WebKit 的 Web Audio 旁路在暂停、跳转后会留着约 1.1 秒旧声音，对原始 WAV 也一样；从头接着录，会把这个偏差当成格式的错。每种操作用一个新的 `<audio>`，先不接旁路做完拖动、暂停，再接上录。产品的播放器不经过 Web Audio。

## 观察事实

实际位置减 `currentTime`，单位秒；负数是放早了。六种操作：首次打开跳到 32.5；播放、暂停、再播；连续拖动六次后停在 100；播放中跳到 40；跳远、跳回再跳远；跳到安静段 135.25。测法自身有约 ±0.1 秒的误差：不会跳错的原始 WAV 是 −0.11 到 +0.07。

| 导入的格式 | WebKit，修复前 | WebKit，修复后 | Chrome，修复前 | Chrome，修复后 |
|---|---|---|---|---|
| FLAC | −79.3 到 +19.9，一次放不出来 | −0.07 到 +0.07 | −0.02 | −0.02 |
| MP3 变码率，有 Xing 头 | −0.47 到 +6.6 | −0.07 到 +0.07 | 未测 | −0.02 |
| MP3 变码率，没有 Xing 头 | −24.2 到 +5.3 | −0.09 到 +0.04 | −33.6 到 −0.3 | −0.05 |
| Ogg Opus | −0.9 到 +5.8 | −0.07 到 +0.07 | 未测 | −0.02 |
| AAC（ADTS，没有容器） | −1.2 到 −0.07 | −0.09 到 +0.04 | 未测 | 未测 |
| MP3 固定码率 | −0.06 到 +0.07 | −0.06 到 +0.07 | 未测 | 未测 |
| M4A（AAC，`+faststart`） | 不处理 | −0.06 到 +0.06 | 未测 | 未测 |

- 下列格式只用较粗的测法测过修复前的 WebKit，误差与 WAV 相同（0.1 秒以内）：索引在末尾的 M4A、分段的 M4A、ALAC、装在 MP4 里的 FLAC、24 位 WAV、没有 Xing 头的固定码率 MP3。
- 给 FLAC 补上每秒一个点的 SEEKTABLE 没有用，误差不变。
- FFmpeg 对 FLAC、变码率 MP3、ADTS 和 Opus 都从正确的位置取，误差不超过 0.03 秒，所以导出一直是对的。
- 没有 Xing 头的变码率 MP3，`ffprobe` 把 240 秒报成 304.8 秒：它的时长只是估计。

## 假设

| 假设 | 验证方法 | 结果 |
|---|---|---|
| 切点或副歌算错了 | 对照时间线与分析出的拍点 | 否：数据一直没变 |
| 服务端的 Range 有问题 | 同一个服务换格式 | 否：WAV 与 M4A 都准 |
| 缺少 FLAC 的 SEEKTABLE | 补上后重测 | 否 |
| Safari 在没有逐帧索引的格式里按字节估计位置 | 换成有索引的容器，同样的声音 | 与结果一致：MP4 和 WAV 都准；没有读 WebKit 与 AVFoundation 的代码确认 |

## 根因

FLAC、MP3、Ogg 和 ADTS 文件里没有每一帧的准确位置。Safari 按码率估计从哪个字节开始放，码率一变就估错，并且不更正 `currentTime`。MP4 的索引写着每个采样在哪，WAV 的位置可以直接算出来，所以都准。

此前只在 Chromium 里测过，而 Chromium 对 FLAC 是准的，所以一直没发现。

## 修复与回归证据

- 修复：不是 MP4 或 WAV 的歌，剪辑服务解码出一份 WAV 给浏览器放（[`venusplayback.go`](../../internal/videocut/app/venusplayback.go)，[做法的比较](../architecture/venus-start-prepare.md#播放副本)）。
- 测试：[`venusplayback_test.go`](../../internal/videocut/app/venusplayback_test.go)。让服务总是发原文件、去掉截断检查、去掉并发合并、去掉清理，各有测试失败。用真 FFmpeg 的那条测试核对节拍声的位置，误差不超过 5 毫秒。
- WebKit 的跳转没有自动测试：CI 是 Linux，没有 WebKit。改播放格式时按“最小复现”重测。

## 后续工作

- 音乐应用也直接放 FLAC 与 MP3，从中间拖动时在 Safari 里可能同样不准，没有测。
- 查播放问题时先问用的是哪个浏览器，Safari 与 Chromium 都要测。

## 关联

- 规格：[开始页与准备页 · 生成设置](../specs/venus-start-prepare.md#生成设置)
- ADR：不涉及
- 运行手册：[安装剪辑的内置曲库](../runbooks/install-videocut-catalog.md)

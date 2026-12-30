# AI 开发与评估

更新时间：2026-11-25

本文记录相册 AI 的模型拉取、模型测试、运行环境打包、数据集与评估命令。以下路径示例以开发机 B 为准；macOS 的模型位置和导出限制见[开发机 C](environments/macos.md)。普通门禁与服务隔离检查见[测试与验证](testing.md)，实验 NAS 上启用 AI 使用[运行手册](../runbooks/enable-photo-ai.md)。

## 拉取模型

`deploy/models/*.json` 固定的模型文件存放在私有仓库 [zhongwater123/A-NAS-assets](https://github.com/zhongwater123/A-NAS-assets) 的 Release 中：每个文件一个 Release，标签为 `sha256-<文件的 SHA-256>`。D-FINE 的 ONNX 和文字识别的两个 GGUF 是我们自己导出、转换的，上游没有；在 arm64 上重新导出的 D-FINE 哈希也不同（见[开发机 C](environments/macos.md)）。新开发机直接拉取：

```bash
scripts/fetch-models.sh /mnt/d/A-NAS-models     # Windows 在 WSL 中运行；macOS 用 ~/A-NAS-models
```

脚本需要 jq 和已登录 GitHub 的 gh，账号要能读这个仓库（请仓库所有者加为协作者）。文件放进脚本里 `layout` 给出的目录（下面的模型测试与评估命令用的就是这些目录），逐个核对清单中的大小与 SHA-256；已就位且校验通过的文件跳过。只拉部分模型时，在目录后列出它们的清单。2 GiB 以上的文件超过 GitHub 单个附件的上限，按 1 GiB 分段存放，下载后拼回；中断后重跑，已下完的分段不再下载，拼接时磁盘写满也一样，腾出空间后重跑。2026-11-04 共 8 个文件，约 4.4 GB。发布与真实模型的系统测试用的内容库按哈希存放模型（`models/<SHA-256>/<文件名>`，见 [`scripts/build-content-packages.sh`](../../scripts/build-content-packages.sh)），与这里的目录不同。

未分段的模型只有在新文件的大小和 SHA-256 都核对通过后才替换同名旧文件；找不到新文件或核对失败时，旧文件保留。分段下载仍会在拼接前移走未通过当前清单核对的同名文件，避免分段、拼接结果和旧文件同时占用空间。若已通过核对的暂存成品因最终放置失败而留下，重跑可重新核对并直接放置，不需要重新下载分段。

新增或更换模型时，按清单在本机放好文件，再上传：

```bash
scripts/fetch-models.sh --publish /mnt/d/A-NAS-models deploy/models/<名称>.json
```

上传前同样核对哈希。新模型的目录先加进脚本里的 `layout`。仓库开启了不可变 Release，发布后不能改动，换文件就是新的 SHA-256 和新的 Release。上传中断会留下草稿 Release，在 GitHub 上删除后重跑。

## 模型交付

新增或更换模型时，提交者在 PR 中链接 `deploy/models/` 下的清单，由清单记录来源、版本、文件大小、SHA-256 和允许的分发范围。自行转换权重时固定转换代码的版本，引入新运行时时说明现有运行时缺少哪项能力。开发服务器上的工作目录可以供评审临时读取。交给发版人员时，提供能按清单重取的 `A-NAS-assets` Release。

从空目录用 `scripts/fetch-models.sh DIR MANIFEST` 重新拉取，确认大小与哈希通过，再用产品实际的加载器处理一个最小输入。PR 中留下命令、结果及仍待实机验证的项目。进入常规发行版的模型还要说明内容包及安装验证入口。`A-NAS-dist` 用于分发已构建的签名软件源，常规发布渠道见[部署手册](../runbooks/deploy-a-nas-packages.md)。

例如，美学打分模型只供内部验收。先激活按 [AI 依赖锁](../../ai/requirements.txt)安装的 Python 环境，再从仓库根目录运行以下命令。下载脚本按[打分器清单](../../deploy/models/qwen35-4b-aesthetic-scorer.json)校验 tar 包。解包后，测试从 `ANAS_AI_SCORER` 指向的目录读取 `MANIFEST.json` 和权重。

```bash
(
  set -eu
  model_root=$(mktemp -d)
  manifest=deploy/models/qwen35-4b-aesthetic-scorer.json
  scripts/fetch-models.sh "$model_root" "$manifest"
  download_dir="$model_root/aesthetic/qwen35-4b-aesthetic-scorer"
  tar -xf "$download_dir/$(jq -er '.file' "$manifest")" -C "$download_dir"
  export ANAS_AI_SCORER="$download_dir/$(jq -er '.directory' "$manifest")"
  test -f "$ANAS_AI_SCORER/MANIFEST.json"
  cd ai
  python -m unittest discover -v -s tests -p test_scorer_model.py
)
```

测试输出应显示真实打分用例执行并通过。独立模型包的构建与分发范围见[美学打分](../architecture/photo-ai.md#美学打分)。

## 模型测试与运行环境

相册 AI Worker（`ai/`）的协议测试只需 Python 标准库：`make ai-test`。使用真实 EmbeddingGemma 2 与 D-FINE 检测器的测试需要 MediaPipe 与 ONNX Runtime，在 Debian 13 开发镜像中运行（镜像已按锁文件的版本装好 ONNX Runtime），模型从开发机预留位置只读挂载（见 [M2 实施方案](../architecture/photo-ai.md#模型与运行环境的交付)）；检测器是用官方权重导出的 `D:\A-NAS-models\dfine-obj365\official\dfine_m_obj365.onnx`（[研究](../research/photo-ai-object-detection.md)）：

```bash
docker build -t anas-ai-dev:trixie -f ai/dev.Dockerfile ai      # 基于 anas-systemd:trixie
docker run --rm --cpuset-cpus=0-3 -v "$PWD:/src:ro" -w /src/ai \
  -v /mnt/d/A-NAS-models/embeddinggemma-2-740m:/models:ro -v /mnt/d/A-NAS-models/dfine-obj365/official:/detector:ro \
  -e ANAS_AI_MODEL=/models/embeddinggemma-2-740m.litertlm -e ANAS_AI_DETECTOR=/detector/dfine_m_obj365.onnx \
  -e PYTHONDONTWRITEBYTECODE=1 anas-ai-dev:trixie /opt/anas-ai/bin/python -m unittest discover -s tests -t .
```

发行用的 Worker 运行环境（[ADR 0016](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)）也在开发机上构建：`scripts/build-ai-runtime.sh` 在同一开发镜像中用 uv 按 [`ai/requirements.txt`](../../ai/requirements.txt) 的哈希安装 wheel，再运行 `pip check`，打包为 `build/ai-runtime/<ID>.tar.gz`，并写出 `build/ai-runtime.json`。发布前把压缩包放进内容库的 `ai-runtimes/`，`make release` 把它打成内容包。缺少压缩包时，见[恢复内容库中的运行环境](../runbooks/deploy-a-nas-packages.md#恢复内容库中的运行环境)。同一 ID 的包已存在时直接复用，因此 NAS 上看到的哈希不变。锁文件由 `ai/requirements.in` 生成：改了它之后，或要升级某个包时，运行 `scripts/build-ai-runtime.sh --lock [--upgrade-package 包名]`，它用 `uv pip compile` 重新解析运行环境与开发工具的两个锁文件。两者都需要 `ai/requirements-dev.txt` 固定版本的 uv 与 jq，都从 PyPI 下载，NAS 不需要。2026-10-10 的包 `ccd886271b067afa` 压缩后 163 MB，解开约 460 MB；2026-10-13 加入 ONNX Runtime 后为 `3eca142df9a765c2`，压缩后 189 MB，解开约 542 MB。

`--lock` 要把约 196 MB 的 PyTorch wheel 整个下载完，才能读到它的依赖。2026-12 共享开发服务器到下载源只有约 300 KB/s，25 分钟超时也没下完，所以在网络较快的机器上运行。只能在慢的机器上运行时，先把这个 wheel 分段下载好，按现有锁文件里的哈希核对，再从本地地址提供给 uv。

AI Worker、Web 搜索和剪辑配乐的运行环境构建命令只在当前运行完整采集校验信息后替换对应的 JSON 清单。若命令失败，原清单可能仍是上一次成功的记录，不能凭文件存在判断本次构建成功。

[Web 搜索](../runbooks/enable-web-search.md)和[剪辑配乐](../runbooks/enable-montage-music.md)的源码缓存只有在各次下载独立通过大小和 SHA-256 校验后才会更新。Web 搜索普通构建与 `--lock` 仍共用已校验的缓存；这不改变运行环境压缩包或 wheel 的构建与发布过程。

## 数据集与评估

AI 的评估（`ai/eval/`：标签阈值校准、搜索取舍与分块向量）使用放在 `D:\A-NAS-datasets`（WSL 中为 `/mnt/d/A-NAS-datasets`）的公开数据集，只在开发机使用，不进入仓库、NAS 或发行包；数据集来源、许可与结论见[标签校准报告](../research/photo-ai-label-calibration.md)。COCO 与 Open Images 元数据按报告中的地址下载并解压后，依次逐张下载其余图片、计算向量、校准阈值：

```bash
AI="docker run --rm -v $PWD:/src -w /src/ai -v /mnt/d/A-NAS-datasets:/datasets \
  -v /mnt/d/A-NAS-models/embeddinggemma-2-740m:/models:ro -v $HOME/.cache/anas-ai-xnnpack:/xnnpack \
  -e PYTHONDONTWRITEBYTECODE=1 anas-ai-dev:trixie /opt/anas-ai/bin/python"
$AI -m eval.fetch --budget-gb 4                       # 先用 HEAD 计算体积，超出预算不下载
$AI -m eval.embed --model /models/embeddinggemma-2-740m.litertlm --weight-cache /xnnpack --tokens 70
$AI -m eval.calibrate --cache "/datasets/cache/<模型 ID>-e512" --report /datasets/report.json --write
```

`eval.embed` 可中断，重跑时只补算缺少的向量；权重缓存放在 WSL 自己的磁盘上，加载比放在 `/mnt/d` 快。`--write` 不带路径时更新 `internal/photos/labels/v1.calibration.json`；`--compare-with` 在两份缓存共有的图片上比较视觉 token 或输入尺寸。

## 标签阈值校准

AI 聚合的阈值按“宁缺毋滥”校准，场景标签的真值来自 COCO-Stuff：只取 `stuff_annotations_trainval2017.zip` 里的 `stuff_val2017.json`（22 MB），用 [remotezip](https://pypi.org/project/remotezip/) 按 HTTP Range 读出，不下载 1.1 GB 的整个压缩包，放在 `/mnt/d/A-NAS-datasets/coco-stuff/`：

```bash
$AI -m eval.calibrate --cache "/datasets/cache/<模型 ID>-e512" --min-precision 0.9 --min-label-precision 0.8 --min-recall 0.1 --write
```

校准集还可以加入 COCO 2017 train 的固定子集（2026-10-12 起）。验证集的 5,000 张让稀有标签和多数场景的照片太少，无法判断某组对不对；子集只用于校准，测试仍只用验证集的测试半。

[`eval.coco_train`](../../ai/eval/coco_train.py) 在开发机宿主上运行，需要 ijson 与 remotezip，不在评估镜像里。它按图片 ID 的哈希取 2 万张，把本机 `annotations_trainval2017.zip` 中的实例标注和远端 stuff 压缩包中的 `stuff_train2017.json` 以流式读取、压缩成每张图的类别与面积（约 11 MB），再逐张下载图片（约 3.1 GB）：

```bash
cd ai && ANAS_DATASETS=D:/A-NAS-datasets python -m eval.coco_train --count 20000
$AI -m eval.embed --model /models/embeddinggemma-2-740m.litertlm --weight-cache /xnnpack --tokens 70 --sets coco-train --no-texts
```

缓存里有子集的向量后，`eval.calibrate` 自动把它们并入校准半。v1 阈值还用 `--hold-back` 手动留下 8 组不启用（原因见[校准报告](../research/photo-ai-label-calibration.md#ai-聚合的严格校准)），写入的阈值文件记下这份名单：

```bash
$AI -m eval.calibrate --cache "/datasets/cache/<模型 ID>-e512" --min-precision 0.9 --min-label-precision 0.8 --min-recall 0.1 \
  --hold-back hot_dog,carrot,wine_glass,scissors,microwave,ball,bridge,sofa --report /datasets/report.json --write
```

## 分块向量与物体检测

分块向量（[M2 实施方案“AI 聚合”](../architecture/photo-ai.md#ai-聚合)）先为 COCO 测试半与 COCO-CN 测试集算每块的向量，再与整图向量比较；中途也可以运行 `eval.tile_search` 查看已算部分的结果：

```bash
$AI -m eval.embed --model /models/embeddinggemma-2-740m.litertlm --weight-cache /xnnpack --tokens 70 --tiles 2 --split test --sets coco,coco-cn
$AI -m eval.tile_search --cache "/datasets/cache/<模型 ID>-e512" --tiles "/datasets/cache/<模型 ID>-e512-tiles2"
```

物体检测与混合检索（[研究](../research/photo-ai-object-detection.md)）用另一个评估镜像：在 `anas-ai-dev:trixie` 上加装 ONNX Runtime（`FROM anas-ai-dev:trixie` 后 `RUN /opt/anas-ai/bin/pip install onnxruntime`，标记为 `anas-ai-dev-ort:trixie`）。D-FINE 的 ONNX 转换放在 `D:\A-NAS-models\dfine-obj365\dfine_m_obj365\`（`config.json`、`onnx/model.onnx` 与记下 revision 的 `hub.json`）。`eval.detect` 为 COCO、COCO-CN 测试集与 Open Images 缓存检测框，可中断续跑；`eval.hybrid_search` 把检测框与已缓存的照片向量组合比较，`--embedder` 第一次运行时编码中文类名，`--half calibration` 在 COCO 另一半上复核：

```bash
DET="docker run --rm -v $PWD:/src -w /src/ai -v /mnt/d/A-NAS-datasets:/datasets \
  -v /mnt/d/A-NAS-models/dfine-obj365:/models:ro -v /mnt/d/A-NAS-models/embeddinggemma-2-740m:/models-eg:ro \
  -v $HOME/.cache/anas-ai-xnnpack:/xnnpack -e PYTHONDONTWRITEBYTECODE=1 anas-ai-dev-ort:trixie /opt/anas-ai/bin/python"
$DET -m eval.detect --model /models/dfine_m_obj365 --threads 4 --sets coco,coco-cn,openimages
$DET -m eval.detect --model /models/dfine_m_obj365 --threads 4 --bench 30 --embedder /models-eg/embeddinggemma-2-740m.litertlm --weight-cache /xnnpack
$DET -m eval.hybrid_search --vectors "/datasets/cache/<模型 ID>-e512" --detections "/datasets/cache/<检测模型 ID>" \
  --embedder /models-eg/embeddinggemma-2-740m.litertlm --weight-cache /xnnpack --report /datasets/runs/detector/report.json
```


## 照片重要性小头

[重要性小头](../research/photo-importance-head.md)在 CUFED 的照片向量上训练。先按固定版本下载 CUFED 的 Hugging Face 镜像（702 MB，`images/` 与 `image_importance.json`；标注文件的 SHA-256 记在研究文档里），再算向量、交叉拟合评估并导出权重：

```bash
hf download Shawn-Huang/CUFED-AlbumBench --repo-type dataset --revision d1e9a034ed66a69bb4fb3a64d94fbe8d625f9dd7 --local-dir "$ANAS_DATASETS/cufed-albumbench"
$AI -m eval.embed --model /models/embeddinggemma-2-740m.litertlm --weight-cache /xnnpack --tokens 70 --sets cufed --no-texts
$AI -m eval.importance_head --vectors "/datasets/cache/<模型 ID>-e512" --report /datasets/runs/importance-head.json --export /datasets/runs/importance-head.npz
```

`--prefix` 指定缓存文件名的前缀，默认是 `eval.embed` 写的 `images`。

## 关联

- [开发环境入口](LOCAL_ENVIRONMENT.md)
- [AI 评估代码](../../ai/eval/)
- [标签校准报告](../research/photo-ai-label-calibration.md)
- [AI 架构](../architecture/photo-ai.md)

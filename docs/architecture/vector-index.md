# 向量索引技术设计

状态：相册的向量同步进索引，排序也从索引读（[ADR 0028](../adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md)，accepted）；Experimental NAS 上同步与影子比对已运行，读路径的部署见[当前状态](../status/CURRENT.md)
更新时间：2026-12-15

本页说明向量索引如何运行、交付、同步与验证。决定与权衡见 ADR 0028；相册的检索语义仍以[相册本地 AI](photo-ai.md#语义搜索)为准。

## 边界

```text
所属服务（例如相册，a-nas-photos；PrivateNetwork，只许 AF_UNIX）
  │ Catalog（SQLite，事实源）── 触发器 ──► vector_outbox
  │ 排序查询 / 预热 / 后台同步 / 对账 / 核对
  │ gRPC over Unix socket：/run/a-nas-vectors/<账号>.sock（0600，属于该账号）
  ▼
anas-vectors-proxy@<账号>.socket / .service（systemd-socket-proxyd，按连接拉起，空闲退出）
  │ 加入实例的网络命名空间，转发到 127.0.0.1:6334
  ▼
anas-vectors@<账号>.service（Qdrant，动态用户 a-nas-vec-<账号>）
  ├── 私有网络命名空间：只有 lo；看不到数据卷与 /var/lib/a-nas
  ├── 存储：/var/lib/a-nas-vectors/<账号>/（系统盘，可随时删除）
  └── 无人需要时停止（StopWhenUnneeded）
```

- 索引只是派生数据。所属服务可以在任何时候清空它，并从自己的 Catalog 重建；Catalog 的备份与恢复不涉及索引。
- 每个持有向量的服务各有一个实例，只有它自己能连（[ADR 0028](../adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md) 决定 2）。其他服务即使与它同组也连不上：套接字是 `0600`，不靠组权限。
- 索引命中不构成授权。点上只有内容 ID 与范围键，查询范围由所属服务的 Policy 给出，结果返回前仍按 Catalog 复核。

## 实例

### 单元

| 单元 | 作用 |
|---|---|
| [`anas-vectors@.service`](../../deploy/systemd/system/anas-vectors@.service) | Qdrant 本身。`DynamicUser` 加 `User=a-nas-vec-%i`，让每个实例有自己的 UID；`StateDirectory=a-nas-vectors/%i`；`PrivateNetwork`；`InaccessiblePaths` 挡住数据卷与产品状态；`Slice=anas-vectors.slice`；`LimitNOFILE=65536`；`StopWhenUnneeded=yes`，没有 `[Install]`，只能经套接字拉起 |
| [`anas-vectors.slice`](../../deploy/systemd/system/anas-vectors.slice) | 所有实例共用的 slice，位于 `anas.slice` 之下；`MemoryHigh=1280M`、`MemoryMax=1536M` 给全部实例一个总上限 |
| [`anas-vectors-proxy@.socket`](../../deploy/systemd/system/anas-vectors-proxy@.socket) | `/run/a-nas-vectors/%i.sock`，`SocketUser=%i`、`SocketMode=0600`；所属服务的单元 `Wants=` 它 |
| [`anas-vectors-proxy@.service`](../../deploy/systemd/system/anas-vectors-proxy@.service) | `systemd-socket-proxyd --exit-idle-time=2s`，`JoinsNamespaceOf=anas-vectors@%i.service`，`Requires=`/`After=` 实例，所以连接到来时先拉起实例；最后一个连接关闭 2 秒后代理退出，实例随之停止。`StartLimitIntervalSec=0`：实例启动失败时套接字不进入 failed、不被删除，所属服务退避后重试即可 |

- 实例名就是所属服务的账号，例如 `anas-vectors@a-nas-photos.service`。单元里只用 `%i`：`%I` 会把 `-` 还原成 `/`。
- 动态用户的名字默认取单元前缀，所有实例会共用一个 UID，所以显式写 `User=a-nas-vec-%i`（不超过 31 个字符）。
- 实例在 `anas-vectors.slice` 里，它位于 `anas.slice` 之下：相册的 AI 门控只看 `system.slice` 与 `user.slice` 的压力，Qdrant 建索引不会因此关掉门控。
- `ExecStart` 运行 [`start.sh`](../../deploy/qdrant/start.sh)。它只解析一次 `/usr/lib/a-nas/vectors/qdrant` 的链接，检查完存储后 `exec` 同一个 Qdrant，软件包升级换掉链接的瞬间也不会“检查的是旧版、运行的是新版”。以下两种情况它先清空存储，交给所属服务重建：
  - **版本**：版本戳记录写入存储的 Qdrant 版本（`qdrant --version`）。版本相同或同一 minor 内的补丁升级，保留存储；换了 minor（单节点不能跳过 minor 版本），或比写入者更旧（降级），清空。已有存储但没有版本戳，或版本戳读得到却不是版本号（例如断电后留下的空文件），同样清空：版本无从判断，而脚本若在这里停下，每次启动都停在计数之前，索引要等人手工删文件才能恢复。
  - **启动失败**：连续两次启动失败也清空，例如段损坏让 Qdrant 加载时 panic（系统测试用损坏的集合配置验证）。每次启动先计为失败，`wait-ready.sh` 等到端口可连后清掉计数。
- 先读状态目录、版本戳和失败计数。存储目录不可用、读取或比较版本出错时，本次启动报错，不清空索引也不增加失败次数；检查日志与状态目录后重试。脚本只会记到两次失败，计数文件缺失或内容不是单个 0、1、2 时不计此前的失败。
- `ExecStartPost` 运行 [`wait-ready.sh`](../../deploy/qdrant/wait-ready.sh)，等 gRPC 端口可以连接；在此之前单元不算启动完成，代理也就不会先于 Qdrant 转发。Qdrant 先退出时（例如上面的 panic）systemd 仍等这个脚本，所以它看 `$MAINPID` 是否还在单元的 cgroup 中，主进程离开后 5 秒判为失败；不用 `kill -0`，因为新的主进程切换到实例的用户之前，脚本无权向它发信号（[调查](../investigations/2026-12-06-vector-readiness-takes-a-starting-qdrant-for-exited.md)）。排队的连接随即再次拉起实例：这 5 秒和实例的 `StartLimitIntervalSec=0` 让套接字不至于因触发上限永久失败，损坏的索引经三次启动恢复（[调查](../investigations/2026-11-25-readiness-scripts-wait-out-timeouts.md)）。

### 配置

[`deploy/qdrant/config.yaml`](../../deploy/qdrant/config.yaml) 是所有实例与测试共用的设置。单元另用环境变量给出存储、快照、临时目录与启动标记文件的绝对路径：默认值是相对路径，在 `ProtectSystem=strict` 下写不进去。

- 只监听 `127.0.0.1`，gRPC 6334。REST 6333 关不掉，但只在实例的命名空间里，代理不转发它。
- 关闭：遥测（命令行再加 `--disable-telemetry`，以防配置没有读到）、Web 面板（它不经鉴权）、CORS、从 URL 恢复快照。
- 资源：
  - 优化与建索引各 1 个线程，`optimizer_cpu_budget: 1`：开发机上 10 万条向量建完时，文件映射的 RSS 峰值从 2.9 GB 降到 0.8 GB，代价是建得慢（[检索功能实测](../research/qdrant-retrieval-features.md)）。
  - WAL 段 1 MB：索引靠重建而不是恢复，稳定后的 WAL 从 37–45 MB 降到 2–3 MB，看不出代价。
  - 空集合的段文件都是稀疏文件，实际占用很小。
- 内存先设 `MemoryHigh=512M`、`MemoryMax=768M`，`anas-vectors.slice` 给全部实例的总上限是 1536M。
  - 这是模板单元的限额，每个实例各一份，按相册（不建图）定。
  - 开发机实测（2026-10-27，与单元相同的限额，不建图的集合，每批 256 条写入 768 维向量）：

    | 规模 | 内存峰值 | 其中匿名 / 文件映射 | `memory.events` | 精确取前 500（中位 / p95） | 实际磁盘 |
    |---|---|---|---|---|---|
    | 2 万 | 428 MiB | 106 / 300 MiB | high 0、max 0、oom 0 | 14.6 / 33.7 ms | 254 MB |
    | 10 万 | 512 MiB（到 `MemoryHigh`） | 90 / 284 MiB（之后） | high 3298、max 0、oom 0 | 53 / 115 ms | 315 MB |

    2 万张的基线在限额之内。到 10 万张，内核在 `MemoryHigh` 处反复回收文件页，没有到 `MemoryMax` 也没有 OOM，但精确检索明显变慢。所以相册超过约 5 万张时，用 drop-in 调高这一实例的限额。
  - Experimental NAS 实测（2026-10-28，Qdrant 1.20.0）：首次同步 733 个对象（写入 730、删除 3）后，实例空闲退出，`MemoryPeak` 为 187 MiB（196,009,984 字节）。
  - Experimental NAS 运行记录（2026-10-28 至 11-06，730 → 784 张）：
    - 实例启动 24 次，起因是每日对账、相册服务重启、同步与搜索。每次约一分钟后空闲退出，处理器 0.35–0.92 秒。
    - 每次的 `MemoryPeak` 为 123–323 MiB（中位 264 MiB），`anas-vectors.slice` 的峰值为 346 MB。没有到 `MemoryHigh`，没有 OOM，没有重启。
    - 实际磁盘 4 MB。
  - 建图的大集合用得更多：[#262](https://github.com/zhongwater123/A-NAS/issues/262) 在 Qdrant 1.19.2 默认配置下测得 10 万条文本常驻约 2 GB。
  - 所以文件分块接入时要单独评估它的实例，需要时用 `anas-vectors@<账号>.service.d/` 的 drop-in 调高，不改模板。
- 磁盘按实际分配的块计：Qdrant 预分配稀疏文件，表观大小是实际的 3 倍以上，小集合可达 30 倍。

### 交付

与模型同一条通道（[ADR 0016](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)）：

- [`deploy/qdrant/qdrant.json`](../../deploy/qdrant/qdrant.json) 固定官方 `qdrant-x86_64-unknown-linux-musl.tar.gz` 的版本、大小与 SHA-256。
- 开发机与 CI 用 [`scripts/fetch-qdrant.sh`](../../scripts/fetch-qdrant.sh) 下载到 `build/qdrant/<sha256>/` 并核对，测试与评估都用这份二进制。
- `make release` 取内容库 `qdrant/<sha256>/` 中的压缩包，核对大小与哈希后解出二进制，打成内容包，软件源中已有时不再构建（[`scripts/build-content-packages.sh`](../../scripts/build-content-packages.sh)）。内容包把它放到 `/opt/a-nas/qdrant/<sha256>/qdrant`；`a-nas` 包的 `/usr/lib/a-nas/vectors/` 链接它，并带上清单、配置与两个脚本。

## 客户端：`internal/vectorindex`

使用官方 Go 客户端 `github.com/qdrant/go-client`，主版本与次版本必须与清单中的服务端一致：测试会核对，Dependabot 不升级它的 minor 与 major。

- **连接**：只连 Unix 套接字。客户端只接受 host:port，所以 `Host` 写成 IP 字面量，再用 `grpc.WithContextDialer` 改为拨号套接字。
- **让实例能空闲退出**：
  - `PoolSize: 1`；
  - `KeepAliveTime: -1`，空闲时不 ping；
  - `grpc.WithIdleTimeout`，空闲约一分钟后断开连接（`Options.IdleTimeout`；只有系统测试经 `ANAS_PHOTOS_VECTOR_IDLE_TIMEOUT` 改为 5 秒，[预热](#预热)靠这一分钟让连接在使用期间保持）。

  否则连接一直开着，代理不会空闲，实例也就永远不退出。实例因此在最后一次请求后约一分钟停止。代理只等 2 秒，所以客户端没有连接时，实例几乎都已经停了：核对记录的 `warm=false` 基本就是冷启动；只有连接刚断开的两三秒里（代理退出、实例停止的过程中）到来的查询会被这样记录，实际只需重连。
- **`Warm()` 不等待**：连接放在 `atomic.Pointer` 里，正在建立连接时 `Warm()` 也立刻返回 false，不会排在拉起实例的那次连接后面，把冷启动记成热的。
- **不在构造时联系实例**：设 `SkipCompatibilityCheck`，所属服务启动时不会把实例拉起来。第一次使用时调用 `HealthCheck`，major.minor 与固定版本不符就拒绝工作。
- **没事不连**：outbox 为空时，同步循环不联系实例；只有对账（启动后第一次空闲时与每天）、有人使用相册（[预热](#预热)与排序）和核对会联系。所以没人用相册、相册也不变时，实例会停下来。
- **只提供类型化的操作**：建集合与 keyword 索引、批量 upsert/delete（`wait=true`，确认写入 WAL 后才返回）、scroll、按范围过滤的查询（可以带分数下限，可以一次发多条）、读别名与切换别名（一次请求里删旧建新，读者不会遇到别名不在的空档）、`Prepare`（连接或 `HealthCheck`，让实例运行）。不接受调用方拼的过滤条件，避免出现“不认识的条件被当成满足”这类问题（#152 审查 S3）。
- **回复上限 256 MiB**：带分数下限的查询返回下限以上的全部点，一批标签查询更是每个标签一份；图库大了会超过 gRPC 默认的 4 MiB，所以放宽到 256 MiB。
- **点 ID**：键的基于名称的 UUID（`github.com/google/uuid` 的 `NewSHA1`，固定命名空间），同一个键总是同一个点。
- **超时**：每次调用最多 2 分钟，覆盖实例冷启动（单元允许 90 秒）。卡住的实例不会一直拖住所属服务，也不会让连接一直忙、实例停不下来。
- **被拒的写入**：索引拒收的写入（例如向量长度与集合不符，gRPC `InvalidArgument`）返回 `ErrRejected`，与连接故障区分开。

## 相册的同步

### outbox（Catalog migration 14）

- `vector_outbox(object_id PRIMARY KEY, version)` 不引用 `objects`：内容对象被删除时级联也会删掉 outbox 行，索引就永远不知道要删这个点。
- 触发器建在 `embeddings`（插入、更新、删除）与 `assets`（插入、删除，以及 `trashed_at`、`library_id`、`object_id` 的更新）上。外键级联删除同样触发子表的删除触发器，所以彻底删除与 Reconcile 清理孤儿也覆盖到了；将来新增的写路径也不需要记得排队。
- 触发器里写入 outbox 必须用 `INSERT … ON CONFLICT(object_id) DO UPDATE SET version = version + 1`，不能用 `INSERT OR REPLACE`：计算向量时 `embeddings` 的 upsert 会让被触发的语句按 ABORT 处理冲突，`OR REPLACE` 会失效，任务随之失败。
- `vector_index_state` 记录当前集合名。
- `embeddings_by_age` 索引让每一批取“最新向量的模型”时不必扫描整张表。
- migration 只有 DDL，不回填：没有集合名记录时，第一次同步会把全部向量排队。

### 集合

- 名称为 `images_v1_<模型 ID 的 SHA-256 前 8 位>_<随机 8 位>`，距离为点积（向量已归一化，与 Go 侧的 `dot` 一致）。payload 是 `object`（内容 ID）与 `libraries`（含未进回收站的非视频资产的图库）。`libraries` 的 keyword 索引在写入第一个点之前建好。
- 不建 HNSW 图（`m = 0`）：10 万张以内，索引里的精确扫描与进程内扫描一样快（前 500：16–20 ms 对 10–18 ms）。默认配置在约 2 万张时就开始建图，既占处理器与内存，前 500 的召回又只有 0.96–0.99，个别查询低到 0.6（[检索功能实测](../research/qdrant-retrieval-features.md)）。
- 目标模型取 Catalog 中最新一条 `embedding/v1` 的模型；新集合的维度取这个模型最常见的向量长度，而不是最新一行的，免得一行损坏的向量定下错误的维度、让其余向量全部被拒。以下情况会新建集合、删掉其他 `images_*` 集合，再把全部向量排队：
  - 目标模型变了；
  - 记录的集合不存在：实例被清空，或版本变化；
  - 名称中的随机部分与 Catalog 记录的不符：例如换了数据卷。

### 剪辑中心的窗口集合

剪辑中心请求过的视频，其窗口向量（`montage-windows/v1`，见[剪辑中心实施方案](videocut-center.md#剪辑分析)的“剪辑分析”）同步进相册实例的另一个集合（[`windowsync.go`](../../internal/photos/windowsync.go)）：
- **名称**：`video_windows_v1_<分析身份的 SHA-256 前 8 位>_<随机 8 位>`；分析身份是模型 ID、向量维数，加上窗口、取帧与编码的参数。payload 是 `object` 与 `libraries`，两者都建 keyword 索引；点的键是 `<object>#<窗口序号>`。不建 HNSW 图。
- **集合的身份**：取最新写入的窗口的身份（`video_windows.created_at`，重算时覆盖写会刷新它），和图片按最新向量选模型一样。所以换模型后第一块写入，集合就换成新身份，不必等最后插入的那个视频重算。
- **outbox**：Catalog migration 18 的 `window_outbox`，触发器建在 `video_windows` 的增删改，以及有窗口的对象的资产增删与图库、回收站变化上。不与 `vector_outbox` 共用：那张表的主键只有 `object_id`，同步只认 `images_*`。
- **同步**：图片的 outbox 清空后，同一个循环再处理窗口的 outbox，每批 16 个视频。
  - 分析还在排队或进行中的视频留在 outbox 里，做完再同步，一个视频的点只写一次，而不是每块都整段重写。
  - 一个视频的点一起换：先按 `object` 过滤删除（`vectorindex.Client.DeleteMatching`，删除时 Catalog 里的窗口行可能已经没了），再从 Catalog 写入当前分析身份的窗口，每次至多 500 个点（约 1.5 MB），远低于 Qdrant 默认 32 MB 的请求上限；没有未进回收站的资产时只删除。
  - 窗口集合的失败单独退避，不推迟图片的同步与对账。
- **对账**：每天一次，与图片集合分开记时间。集合不在就新建并把全部有窗口的视频排队；集合在就逐点比对：点数、窗口序号与 `libraries` 与 Catalog 不符的视频重新排队，分析还在进行的视频跳过。Catalog 里没有窗口时删除集合。
- **别名**：同步写的和搜索读的都是 Catalog 的 `vector_index_state` 记的那个集合，按集合名访问。别名 `video_windows_v1` 不用来寻址，只标记“这个集合已经写满”（[#599](https://github.com/zhongwater123/A-NAS/issues/599)）：
  - 换了身份时，新集合在旁边建好并写入，`vector_index_state` 随即改记新集合，别名仍指向旧集合；window outbox 清空、全部视频都写进新集合后，别名一次切过去（日志 `photo vector index switched`）。
  - 搜索只在别名指向 `vector_index_state` 记的集合时读索引。它不是每次都去读别名：同步循环记着自己最后一次看到或切过去的别名指向哪个集合，搜索直接信这个记忆，记忆里不是当前集合时（服务刚启动、新集合还在写）才问一次索引。所以换模型期间旧集合没有读者：被搜的视频还有旧身份的窗口时回答 `model_mismatch`，都重新分析过、新集合还没写满时读 Catalog（见下文“读者”）。
  - 旧集合留到下一次换身份，不再同步。换回之前的模型时，同身份的旧集合被重新启用（`reused`）而不是新建：它停更期间的变化未知，所以照新集合的做法把全部视频排队重写，写完后别名切回。所以窗口集合至多两个：正在写的，与别名还指着或上一次指过的那个。
  - 别名只在同步或对账做完一批、outbox 为空时检查；记得它已指向当前集合时不联系实例。对账先忘掉这个记忆，实例丢了别名（例如清空了存储）时下一次就补上。
  - 索引丢了集合时（例如实例清空了存储，别名随集合一起没了），结果始终由 Catalog 给出，原因分两步记。服务运行期间丢的：第一次搜索还照记忆去问，索引回答没有这个集合，记一次 `the vector index failed` 并进入出错后的等待，同时忘掉记忆；等待过后的搜索读别名、再看索引里还有没有这个集合，没有就记 `the vector index has lost the windows collection`。服务启动前就丢了的，第一次搜索直接记后者。集合在下一次有视频排队同步或每天对账时重建；搜索发现它丢了不会立即重建（图片集合会）。
- **读者**：剪辑中心二次编辑的文字搜镜头，经相册授权套接字的 `searchWindows`（[ADR 0039](../adr/0039-edit-montage-films-as-server-side-drafts-saved-as-new-versions.md) 第 8 项，[`windowsearch.go`](../../internal/photos/windowsearch.go)）。它是这个集合唯一的读者，剪辑中心的其他读取仍从 Catalog 读窗口向量。
  - **范围**：授权里主人现在看得到、窗口分析已完成的视频。按 `object` 过滤，命中的点还要是这些视频、窗口序号在窗口数以内，否则忽略：索引命中不构成授权。调用方可以再给一份视频名单，只搜其中的几个（一种说法把 k 个窗口占满时，分批再问）；名单只在授权内收窄，授权外的和不存在的一样，搜不到东西。
  - **模型不一致**：这些视频（含分析未完成的）在 Catalog 里有任何一个窗口的身份不是文字模型的身份，就回答 `model_mismatch`，不回答空结果或只搜其余视频。
  - **结果与精确扫描相同**：做法同图片的[读路径](#结果与精确扫描相同)，没有加分。先取前 k 个加超取，有效命中不够就加深；第 k 名的分数减 10⁻⁴ 作为截线，没取尽就带这个下限再取到尽；截线以上的窗口从 Catalog 读向量，用 float64 重算后排序。outbox 里的视频不问索引，直接按 Catalog 算。排序先按分数，同分按内容 ID 与窗口序号，所以两条路径逐个相同。
  - **读 Catalog**：以下情况逐个视频读 Catalog 的窗口向量精确计算，结果相同；原因同样记入 `photo search reads the Catalog's vectors`，与图片共用出错后的等待：

    | reason | 级别 |
    |---|---|
    | `the vector index has no windows collection for the model` | info |
    | `the vector index is still filling the windows collection` | info |
    | `the vector index has lost the windows collection` | info |
    | `too many videos wait for the vector index` | info |
    | `the vector index failed` | warn，带 `error` |
    | `the vector index failed recently` | info |

  - 测试：[`TestWindowSearchReadsTheIndexAsTheCatalogDoes`](../../internal/photos/windowsearch_test.go)、`TestWindowSearchWorksWithTheIndexStopped`、`TestWindowSearchSaysWhyItReadsTheCatalog`、`TestWindowSearchSaysTheIndexLostItsCollection`、`TestTheWindowsAliasMovesOnceTheNewCollectionIsFull`、[`TestAWindowSearchFindsOnlyTheGrantsVideos`](../../internal/photos/leak_test.go)。

### 同步循环

`RunVectorSync` 在 `RunBackground` 中运行，与 AI 后台任务共用门控：

1. 读一批 outbox 行（`object_id` 与 `version`）及其目标状态：当前模型的向量，以及所在图库，即未进回收站、非视频资产所在的图库集合。读完立即结束查询。Catalog 只有一个连接，查询开着时等待 Qdrant 冷启动，会卡住整个相册 API。
2. 有向量、图库集合非空的对象 upsert；其他的删除点。模型与集合不符的向量也删除。
   - 索引拒收一批时，逐个重试，只把拒收的对象跳过。被拒的对象也移出 outbox，日志以 warn 记录拒收数，下一次对账再试，这样一个永远写不进去的点不会卡住整个队列。
3. 用一个短事务删除 `object_id` 与 `version` 都没变的 outbox 行；同步期间又有变化的行留到下一轮。

- 集合确认存在一次后，后续的批次不再每批调用 `ListCollections`；同步出错时清掉这个记忆，下一批重新确认。
- Catalog 里已经没有向量时，删除集合，并只在仍然没有向量时清空 outbox 与状态（同一事务里的条件删除）。这样与此同时写入的第一个向量不会被一起清掉。
- 连不上实例或同步出错时不影响相册其他功能，下次重试的间隔从空闲间隔起逐次加倍，最长 30 分钟。持续失败的索引因此不会被重试一直拉着不停。

### 对账

- 服务启动后第一次空闲时跑一次，之后每天在门控允许时跑一次。它先确认集合还在（不在就新建并把全部向量排队），再 scroll 出所有点的 ID 与 `libraries`，与 Catalog 计算出的目标比较，差异写回 outbox，并在日志中记录差异数。
- 集合是这一次新建的，就到此为止：全部向量已经排队，没有可比的，也不记对账日志。所以首次安装后第一条 `reconciled` 在一天后，或相册服务重启后的第一次空闲时出现。
- 它覆盖 outbox 看不到的偏差：实例因换版本清空了存储、Catalog 被恢复到旧快照、Qdrant 掉电丢失已确认的写入。它也把“同步偏差”与“近似检索的召回”分开统计。
- 它只比较点的有无与 `libraries`，不比较向量：内容对象按内容寻址，同一对象在同一模型下的向量总是相同，换模型则换集合。

## 读路径

### 哪些查询读索引

| 功能 | 怎么读 |
|---|---|
| 文搜图 | 索引在搜索的图库范围内精确取前 500，再按 Catalog 的向量精确打分；检测器的加分照旧。名称、照片中的文字或检测命中的照片排在相似度之上的分档里，直接按 Catalog 打分 |
| 以图搜图、找相似 | 同上，加分是物体重合（最多 0.1） |
| AI 聚合的计数与照片列表 | 每个标签一条带分数下限的查询，一次发出；下限附近与最相似的照片按 Catalog 重算，列表全部重算 |
| 文字识别的路由 | 不排序，按内容 ID 分页读 Catalog（每页 500） |
| 人物与宠物聚类 | 不变，不进索引（[ADR 0028](../adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md) 第 4 条） |

切换前，相册服务在第一次搜索时把全部图片向量读进内存并一直留着；现在内存里不留向量，一次排序只读它要精确打分的几百条。

### 结果与精确扫描相同

索引只负责选出“可能排进前面的对象”，排序用的分数仍来自 Catalog，所以结果与切换前的精确扫描逐位相同（[`vectorsearch.go`](../../internal/photos/vectorsearch.go)）：

1. **候选由 Policy 给出。** 只有参与本地 AI 的候选对象可以排序。索引里多出来的点（Catalog 已经没有的，或不在这次候选里的）一律忽略：索引命中不构成授权。
2. **排队中的对象从 Catalog 打分。** outbox 里的对象在索引里可能是旧版本或者不存在，直接读 Catalog 的向量打分，与索引的答案合并。
3. **截线留出余量。** 索引用 float32 打分，Catalog 用 float64。名称、文字或检测命中的照片不参加这一步，索引只为其余的照片排名：先用索引的分数加上加分排出第 k 名作为截线（k 是要排的数目，其余照片更少时取其余照片的数目）；凡是相似度不低于“截线 − 加分上限 − 10⁻⁴”的对象都可能排进前 k。第一次取得不够深时，带这个分数下限再取一次，直到取尽。这样一个相似度稍低、靠加分进前 k 的对象也不会漏掉。
4. **截线附近以上全部重算。** 分数在截线 10⁻⁴ 以内及以上的对象，以及名称、文字或检测命中的照片，都从 Catalog 读向量、用 float64 重新打分；之后的分档与排序与切换前相同。查询几乎命中所有名称（例如“png”）时，索引只问一次，排序几乎全部按 Catalog 的向量做，与切换前的扫描量相当。
5. **标签同理。** 用“下限 − 10⁻⁴”取出，下限 10⁻⁴ 以内的与最相似的（相差 2 × 10⁻⁴ 以内）按 Catalog 重算，是否计入以 Catalog 的分数为准；照片列表的分数全部重算。

[`TestTheIndexRanksAsTheCatalogDoes`](../../internal/photos/vectorsearch_test.go) 用 620 张照片（其中 48 张读出了文字），在三个阶段比较两条路径的全部结果，包括命中全部名称、部分名称与照片文字的查询：全部同步、有新照片排队（另有一张进了回收站）、集合丢失。每个阶段还把第一次的超取设为 0 再比一次，让“带下限再取”真的发生。

### 读 Catalog 的回退

以下情况一次排序改为按批读 Catalog 的向量，结果相同，只是更慢：

- 索引里没有这个模型的集合：首次同步前，或换模型后新集合还没建好；
- outbox 排队超过 2000 个对象，例如大批导入时；
- 索引出错，例如实例起不来或超时；
- 索引刚出过错，还在等待中（见下文）。

候选不超过 2000 个时按 ID 读，否则按内容 ID 分页读全部向量；每读完一批就释放 Catalog 唯一的连接。日志记 `photo search reads the Catalog's vectors`，带 `reason`：

| reason | 级别 |
|---|---|
| `the vector index has no collection for the model` | info |
| `too many photos wait for the vector index` | info |
| `the vector index failed` | warn，带 `error` |
| `the vector index failed recently` | info |

同一原因 10 分钟内只记一次。关闭索引（见下文）时不记。

### 出错之后

- 索引出错后，排序 1 分钟内不再问它，预热也不拉起实例；连续出错时等待加倍，最长 30 分钟。它答上一次就恢复。这样实例坏了或启动卡住时，搜索不会每次都等它（单元最长允许 90 秒启动），也不会一直把它拉起来。
- 索引说集合不存在（实例清空了存储，例如连续两次启动失败）时，同步循环立即确认并重建集合，把全部向量排队，不等门控，也不等每天的对账；写入仍等门控。在此之前排序读 Catalog。
- 测试：[`TestAFailingIndexIsLeftAloneForAWhile`](../../internal/photos/vectorsearch_test.go)、`TestALostCollectionIsMadeAgainAtOnce`。

### 预热

- 相册 API 的每个请求都调用 `PrepareVectors`，读 AI 状态的请求除外（窗口开着时会轮询它）。
- 它至多每 20 秒一次，不等待：没有连接时建立连接（拉起实例），有连接时发一次 `HealthCheck`。客户端空闲约一分钟才断开，所以有人在用相册时实例一直运行，最后一个请求约一分钟后停止。
- 冷启动（Experimental NAS 上 0.3–0.6 秒）因此多数落在打开相册时，而不是第一次搜索。
- 没有本地 AI 时不预热。

### 核对

取代影子比对，确认索引与 Catalog 一致（[`vectorcheck.go`](../../internal/photos/vectorcheck.go)）：

- 文搜图的第一页、查询中没有人物名、这次排序读的是索引时，请求路径把查询向量、范围与候选对象非阻塞地交给后台 worker；忙时丢弃。
- worker 至多每 10 分钟核对一次：让索引按同样的范围取前 500（不加分），再从 Catalog 读全部候选的向量精确排序，比较前 10、100、500；分数与第 k 名相差 10⁻⁵ 以内的并列照片都算命中。
- 两边都是精确结果，overlap 应为 1。低于 1 说明索引选错或漏了对象，日志级别为 warn。
- 日志 `photo vector index check`：`collection`、`candidates`、`overlap10`、`overlap100`、`overlap500`、`index_ms`（索引选对象的时间）、`exact_ms`（从 Catalog 读全部候选并排序的时间）、`warm`。不记录查询文本与名称。失败时记 `photo vector index check failed`。
- 它要读全部候选的向量，所以间隔放宽到 10 分钟（`photoservice.VectorCheckInterval`）。失败的核对同样计入间隔，坏掉的索引不会在每次搜索后都被再问一次、记一次日志（`TestFailedChecksAreSpaced`）。

### 换模型

- 现在：目标模型变了，同步就新建集合、删掉旧集合、把全部向量排队。新集合写满之前，查询向量的模型与集合不符，排序读 Catalog；结果照旧，只是更慢。
- 后续集合的前提：视频分段与文件分块的规模大得多，换模型期间不能都回退到 Catalog。它们接入前要先改为集合别名：新集合建好并写满后一次切换别名，回滚时切回。剪辑中心的窗口集合只做了前一半（见上文“剪辑中心的窗口集合”）：新集合写满后才切别名，但读写仍按集合名，别名只标记“写满了”，换模型期间它的搜索回答 `model_mismatch` 或读 Catalog，不读旧集合。让读者经别名继续读旧集合还没做，随这些后续集合接入时做；相册的图片集合到时一起改。

### 切换前的影子比对

切换前（2026-10-26 至 11-06），索引只做影子比对：文搜图的第一页在后台再用索引精确取前 500，与相册服务内存中的精确扫描比较，用户看到的结果仍来自扫描。

Experimental NAS 结果（2026-10-28 至 11-06，候选 720–778 张）：

- 共 53 次比对，overlap@10/100/500 全部为 1。
- 实例已有连接时 45 次，索引耗时中位 3 ms、p90 4 ms、最大 46 ms；需先启动实例时 8 次（占 15%），298–592 ms。
- 同一批对象在相册服务里精确排序都不超过 2 ms。
- 用户据此于 2026-11-06 决定读路径改用索引（[ADR 0028](../adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md) 第 7 条）。理由是内存与重建边界，不是速度：10 万张以内，索引里的精确检索不比进程内扫描快。

单个成员可见的照片超过约 10 万张、精确检索又超出延迟预算时，才考虑建图；取前 500 时 `hnsw_ef` 要不低于 2000。

## 关闭与回退

- 关闭：在 `anas-photos.service` 的 drop-in 中把 `ANAS_PHOTOS_VECTOR_SOCKET` 设为空，相册就不再同步与核对，排序全部读 Catalog（结果相同，更慢），其他行为不变。
- 删除索引：停止实例后删掉它的 StateDirectory，下一次同步会重建。
- 回到 migration 13 之前的版本：删除触发器与两张表，把 `user_version` 改回 13（以 `a-nas-photos` 执行）。步骤见[手册](../runbooks/enable-vector-index.md)。

## 将要接入的集合

| 所属服务 | 集合 | 内容 | 状态 |
|---|---|---|---|
| 相册（`a-nas-photos`） | `images_*` | 每个内容对象一个整图向量 | 同步；排序从索引读（2026-11-06） |
| 相册（`a-nas-photos`） | `video_windows_v1_*` | 剪辑中心按项目请求的视频，每 2 秒一个窗口向量；向量在 Catalog，不建 HNSW | 同步（[剪辑中心方案](videocut-center.md#窗口向量)）；二次编辑的文字搜镜头在别名 `video_windows_v1` 指向它（已写满）时读取（[#599](https://github.com/zhongwater123/A-NAS/issues/599)） |
| 相册（`a-nas-photos`） | 视频分段 | 每个视频多个分段向量，按最佳片段打分 | 计划中（#207） |
| 文件索引（另一个实例） | 文件分块 | 中文全文与语义融合，按文件归并 | 计划中（#208） |

人脸与宠物向量不进入任何索引：聚类需要阈值内的全部邻居，留在 Catalog 中精确计算（[人物与宠物](photo-people.md)）。视频分段与文件分块用哪些检索功能（分组、多向量 MaxSim、中文 BM25 与融合、公式重排），以[检索功能实测](../research/qdrant-retrieval-features.md#特性取舍)为准。

后续使用方接入的前提：**向量必须留在它自己的 Catalog 里**。索引随时可能被清空（换 minor 版本、启动连续失败、换模型、人工删除），只有向量在 Catalog 里，重建才只是重新写入；否则每次都要在处理器上重新编码，可能要几个小时。

后续使用方的读路径会以索引为主，还要考虑：

- **冷启动**：实例按需启动、空闲约一分钟后停止，隔一会儿的第一次搜索要等 0.2–1 秒（带全文索引 0.4–0.9 秒）。相册的做法是有人使用时[预热](#预热)。
- **内存账按使用方算**：每个实例用自己的 drop-in，`anas-vectors.slice` 给总上限；各单元的上限不是预留，后台建索引、AI 整理与多人对话同时发生时的总内存，在实机维护窗口里压测。
- **换模型不中断搜索**：先改为集合别名（[换模型](#换模型)）。
- **同一个模型的向量**：以后的视频、音频与文本由同一个 embedding 模型输出向量（2026-11-06 用户），处在同一个向量空间，跨类型搜索可以用一个查询向量分别问各集合再合并。集合仍按使用方与内容分开，各自有范围键、重建与内存账。

两份实测给后续集合的选项：

- **建图与否**：按规模决定。
  - 精确扫描在十万级以内与进程内扫描一样快，召回为 1。
  - 建 HNSW 时召回靠查询宽度保住：[#262](https://github.com/zhongwater123/A-NAS/issues/262) 测得 `hnsw_ef` 128 时带过滤的召回只有 0.88–0.95，照片取前 50 要 512（0.993），50 万个未去重的视频帧要 1024（0.984）；取前 500 时要 2000 以上（检索功能实测）。
  - 视频按视频存多向量（分数逐位等于最佳片段），还是按帧存点加 HNSW（#262：50 万帧过滤到单个视频 16 ms），取决于去重后还剩多少片段，在 [#207](https://github.com/zhongwater123/A-NAS/issues/207) 的设计中定。
- **内存不够时**：向量与 HNSW 放磁盘、int8 量化副本常驻并重排（#262：50 万帧常驻 952 → 466 MB，查询 4 → 20 ms）。binary 量化在这些向量上召回只有 0.5–0.65，不用。
- **写入**：先建 payload 索引再写入（#262：不建时写入慢 7 倍，带过滤的大 k 查询慢 3 倍），每批 64–256 条。

## 验证

- `internal/vectorindex` 与相册同步的测试使用真实的固定版本二进制（`ANAS_QDRANT_BINARY`）；`ANAS_QDRANT_REQUIRED=1` 时缺少二进制即失败，CI 设置了它。
- [启动脚本测试](../../scripts/test_vector_start.py)用临时目录与替身程序验证版本判断、读取失败后的重试和连续两次失败后的恢复。
- [系统测试](../../scripts/system-test.sh)覆盖以下各项：
  - 实例只有 `lo`，代理与实例在同一个网络命名空间；
  - 实例读不到数据卷与产品状态；
  - 每个实例有自己的动态 UID；
  - 套接字只有所属账号能连；
  - 连接时拉起实例，空闲后退出；
  - 同版本保留存储，跨 minor 版本或连续两次启动失败后清空存储；
  - 篡改过的压缩包被拒绝；
  - 导入照片后，点出现在集合中；
  - 相册服务重启后的一次搜索读索引，后台核对与 Catalog 一致（overlap 全部为 1），没有回退到 Catalog。
- `TestTheIndexRanksAsTheCatalogDoes` 比较两条路径的全部结果（见[结果与精确扫描相同](#结果与精确扫描相同)）；`TestChecksCompareSearchesWithTheCatalog` 验证核对能发现索引缺点、对账后恢复为 1，以及索引里多出的点不会出现在结果中。

## 关联

- [ADR 0028](../adr/0028-index-vectors-in-a-rebuildable-qdrant-instance-per-owner.md)、[ADR 0016](../adr/0016-ship-photo-ai-as-a-built-in-offline-capability.md)、[ADR 0011](../adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md)
- [相册本地 AI](photo-ai.md)、[相册技术设计](photo-library.md)、[人物与宠物](photo-people.md)
- [启用向量索引手册](../runbooks/enable-vector-index.md)
- 代码：[客户端](../../internal/vectorindex/vectorindex.go)、[同步与对账](../../internal/photos/vectorsync.go)、[读路径](../../internal/photos/vectorsearch.go)、[窗口集合](../../internal/photos/windowsync.go)与[窗口搜索](../../internal/photos/windowsearch.go)、[核对](../../internal/photos/vectorcheck.go)、[预热与日志](../../internal/photoservice/photoservice.go)
- [Qdrant 检索特性试验](../research/qdrant-retrieval-features.md)
- [#66](https://github.com/zhongwater123/A-NAS/issues/66)、[#152](https://github.com/zhongwater123/A-NAS/issues/152)、[#207](https://github.com/zhongwater123/A-NAS/issues/207)、[#208](https://github.com/zhongwater123/A-NAS/issues/208)、[#262](https://github.com/zhongwater123/A-NAS/issues/262)（嵌入式、图 + 向量方案与 Qdrant 的选型横比）

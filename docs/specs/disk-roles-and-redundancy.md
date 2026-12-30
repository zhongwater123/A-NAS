# 硬盘用途与数据卷冗余

状态：partial（M1、M2 implemented；M3 draft）
更新时间：2026-12-15

## 目标

插入新硬盘后，管理员在“设置 → 存储”中决定它的用途：加入数据卷并选择冗余方式（镜像、扩容或条带），或者在备份功能落地后用作备份盘。

此前数据卷只能建在一块硬盘上。已有数据卷时，服务端拒绝生成新计划（`409 data_volume_exists`），“存储”也就没有任何入口。2026-10-20 实验 NAS 接入第二块 ST500DM002 时，这块盘只能闲置。而且即使有入口，这块盘也选不了：它带着一份没有被组装的旧 md 阵列签名（`linux_raid_member`，卷标 `OrangePi3B:0`），现有规则把它判为“使用中”。

数据卷仍然只有一个。挂载点、文件系统 UUID、空间、相册、应用与快照都不变，变化的是它可以由多块硬盘组成。技术取舍见 [ADR 0025](../adr/0025-span-the-data-volume-across-disks-with-btrfs-profiles.md)。

## 冗余方式

| 冗余方式 | 界面名称 | Btrfs 数据 / 元数据 | 硬盘数 | 可用容量 | 坏一块硬盘时 |
|---|---|---|---|---|---|
| 单盘 | 单盘 | single / dup | 1 | 这块盘 | 丢失全部文件 |
| 镜像 | 镜像（RAID 1） | raid1 / raid1 | 2 块及以上 | 总容量的一半，且不超过“总容量减去最大的一块” | 文件不丢，数据卷继续使用，提示更换 |
| 扩容 | 扩容（不冗余） | single / raid1 | 2 块及以上 | 各盘相加 | 数据卷离线；坏盘上的文件丢失，其余文件可按手册取回 |
| 条带 | 条带（RAID 0） | raid0 / raid1 | 2 块及以上 | 各盘相加，容量不同时以 Btrfs 的估算为准 | 数据卷离线，几乎所有文件丢失 |

- 两块盘及以上时，元数据始终保留两份，所以扩容和条带坏一块盘后，文件系统结构仍然完整。
- 镜像只防硬盘损坏，不防误删、勒索或整机损坏。误删的文件靠回收站与快照找回，整机故障靠备份（[#27](https://github.com/zhongwater123/A-NAS/issues/27)）。界面在选择冗余方式处写明这一点。
- 不提供 RAID 5/6、RAID 10 和三副本，原因见[非目标](#非目标)。

## 非目标

- 第二个独立数据卷（另一个挂载点，按空间选择所在的卷）。空间、相册、应用、快照、ACL 修复和文件代理都以唯一数据卷为前提。
- RAID 5/6：Btrfs 上游把它标为 unstable，只用于测试。RAID 10 与三副本分别需要 4 块和 3 块盘，等硬件具备后再加入。
- 备份盘：用途选择中列出，标“规划中”、不可选；行为由 [#27](https://github.com/zhongwater123/A-NAS/issues/27) 定义。
- USB 硬盘（[#25](https://github.com/zhongwater123/A-NAS/issues/25)）仍不能加入数据卷。
- 加密、SSD 缓存、热备盘、定期 Scrub 计划。

## 场景

实现分三步，每步都可以单独验收。M1 让第二块盘可用；M2 让镜像真正承受掉盘；M3 补齐改变主意的路径。

### M1：发现未使用的硬盘

- Given：数据卷在线，新接入一块 SATA 或 NVMe 硬盘。
- When：管理员打开“存储”。
- Then：
  - 磁盘列表中这块盘显示“未使用”。
  - 数据卷卡片下方提示“发现 1 块未使用的硬盘”，带“设置用途…”按钮。
  - 不合格的盘显示原因，例如“USB 硬盘不能加入数据卷”“正被其他阵列使用”。
  - 成员只看到“未使用”，没有入口。
  - 磁盘列表来自宿主机快照。控制器支持热插拔时，新盘不用重启就会出现；否则重启后出现。

### M1：旧系统留下的签名

- Given：新盘上有其他系统留下的分区、文件系统或阵列签名，但没有被挂载、组装、激活或启用。例如实验 NAS 的 `sda1` 带有未组装的 `linux_raid_member`，卷标 `OrangePi3B:0`。
- When：管理员选择这块盘。
- Then：
  - 它是合格的候选盘，标“有旧数据”。
  - 核对计划时逐条列出签名类型与卷标，并写明“这块盘可能来自其他 NAS 或电脑，清除后无法恢复”。
  - 正在使用的成员仍然不可选：已组装的 md 阵列、已激活的 LVM 卷组、已打开的 LUKS 卷、启用中的 swap，以及任何挂载。

  本条取代[数据卷初始化](basic-storage-and-sharing.md#数据卷初始化)第 1 条中的“不是 swap/md/dm 成员”。

### M1：加入数据卷

- Given：数据卷是单盘，在线、可写，没有正在进行的转换；有一块合格的未使用硬盘。
- When：管理员点击“设置用途…”。
- Then：“存储”中展开向导。样式沿用初始化向导，计划同样保存在桌面会话中，切换分区或关闭窗口后仍然显示。
  1. **用途**：“加入数据卷”（默认），以及不可选的“用作备份盘（规划中）”。
  2. **冗余方式**：镜像、扩容、条带三张卡片。每张卡片写明：
     - 加入前后的可用容量，例如“465.8 GB → 465.8 GB”“465.8 GB → 931.5 GB”；
     - 坏一块盘的后果。

     两块盘时，“镜像”标“推荐”并默认选中。如果已用空间超过某种方式加入后的可用容量，这种方式不可选，并写明原因，例如“已用 620 GB，超过镜像后的 465.8 GB”。
  3. **核对计划**：显示目标盘、身份指纹、将清除的签名、所选冗余方式与加入前后的容量、逐条动作、有效期，并要求输入确认短语，与初始化相同。
  4. **执行**：清除签名、建分区并加入数据卷，只需几秒。完成后显示“硬盘已加入数据卷”；镜像和条带随即在后台开始转换。
- 转换期间：
  - 数据卷照常读写。
  - 数据卷卡片显示“正在转换为镜像 37%”、已转换和全部的数据量，以及按最近速度估算的剩余时间。
  - 卡片写明“完成前坏一块盘仍可能丢数据”。
  - 重启或断电后，转换自动继续。

### M1：给多块硬盘组成的数据卷加盘

- Given：数据卷由两块及以上硬盘组成，在线、可写，没有正在进行的转换或分散；有一块或几块合格的未使用硬盘。
- When：管理员点击“设置用途…”。
- Then：
  - “发现 N 块未使用的硬盘”写明加入后数据卷仍为原来的冗余方式，例如“数据卷仍为镜像（RAID 1）”。
  - 向导只有“硬盘与用途”“核对计划”“执行”三步，没有冗余方式这一步。勾选硬盘后显示加入前后的可用容量，例如两块 465.8 GB 的镜像加一块为“466 GiB → 699 GiB”，加两块为“→ 932 GiB”。
  - 冗余方式保持不变：镜像加盘后仍只能坏一块盘。改成扩容或条带属于 M3 的“更改冗余方式”，因为那会放弃冗余；接口收到别的冗余方式时返回 `422 layout_change_unsupported`。
  - 镜像的每个块组都要在两块硬盘上各占一份空间。原有硬盘快满时，新盘找不到配对的空间，加入后大部分仍用不上。此时计划多一步“在后台把已有文件分散到全部硬盘，新增的空间才能全部用上，期间可以照常使用”；原有硬盘空间充足、或一次加入两块时没有这一步，已有文件不动，新写入的数据自然用上新盘。
- 分散期间：
  - 数据卷卡片显示“正在把文件分散到全部硬盘”和“还有 X 空间要等文件分散完才能使用”。Btrfs 不报告分散的进度，只显示剩下的；空间全部可用后 Host Agent 在半分钟内停下 balance。
  - 数据卷照常读写，冗余不受影响；Btrfs 运行任何 balance 时都不能加入硬盘（`409 volume_busy`），“设置用途…”写明“文件分散完后才能加入新硬盘。”。
  - 被关机或重启打断时，卡片显示“分散文件已暂停”和“继续分散”，Host Agent 在下一次检查时接着分散。
  - 原有硬盘几乎全满、块组也都装满时，分散腾不出配对的空间。卡片显示“分散后仍有空间用不上”和还有多少用不上，说明删除或移走一些文件后点“继续分散”；Host Agent 不再自动重试，直到硬盘变化（加盘、更换或扩大）或管理员点“继续分散”，重启后也一样。
- 扩容与条带加盘同样保持原来的方式，不分散：它们的块组只需要一块盘上有空间，新盘的容量直接可用。条带的已有数据仍留在原来的硬盘上，读写速度不随新盘提高，上游为此建议加盘后做一次完整的数据 balance，本规格不做。

### M1：没有数据卷时用多块盘初始化

- Given：尚未创建数据卷，有两块及以上合格硬盘。
- When：管理员打开“初始化数据卷…”。
- Then：
  - 第一步可以勾选多块盘。
  - 勾选两块及以上时，出现与上面相同的冗余方式选择，默认选中镜像。
  - 只勾一块时与现在相同，创建单盘数据卷。
  - 确认短语包含每块所选盘的 ID 后缀，执行时一次清除并格式化全部所选盘。

### M1：数据卷卡片

- Given：数据卷存在。
- When：打开“存储”或“概览”。
- Then：
  - 数据卷卡片显示冗余方式、组成它的硬盘（型号与 ID 短码）、已用与总容量，以及状态：在线、转换中、缺少硬盘、离线、只读。
  - 磁盘列表中，组成数据卷的每块盘的角色都是“数据盘”。

### M2：镜像少了一块硬盘

- Given：数据卷是镜像，一块盘损坏或被拔出。
- When：运行中掉盘，或开机时缺少这块盘。
- Then：
  - 数据卷继续可读写。
    - 运行中掉盘：数据卷保持挂载，Btrfs 只往剩下的盘写。
    - 开机时缺盘：systemd 先等这块盘 90 秒（盘起转慢时照常挂载），然后 Host Agent 以降级方式挂载。开机因此多花约 90 秒。
  - 系统健康为严重：“数据卷缺少 1 块硬盘”，处理办法是“尽快在‘设置 → 存储’中更换硬盘”（`volume_degraded`，见[系统健康](system-health.md)）。
  - 数据卷卡片标“缺少硬盘”，列出缺失硬盘的型号与 ID 短码。
  - 降级期间新写入的数据只有一份。

### M2：上次留下的盘不在

- Given：镜像曾在缺一块盘时运行并写入过数据，下一次开机时偏偏只有那块缺过的旧盘在。
- Then：
  - Host Agent 不挂载数据卷：旧盘上没有降级期间写入的数据，两块盘各自写下去就无法再合并。
  - 系统健康为 `volume_offline`，Host Agent 的系统日志写明原因。
  - 接回降级期间留下的那块盘后重启即可恢复。
  - Host Agent 在系统盘的 `/var/lib/a-nas-host/degraded-volume.json` 中记下降级期间留下的盘，冗余恢复后删除。系统盘重装后这条记录不在，这道保护随之失效。

### M2：更换硬盘

- Given：镜像缺少一块硬盘，并插入了一块合格的新盘，容量不小于缺失的那块。
- When：管理员在数据卷卡片点“更换硬盘…”，选择新盘、核对计划并输入确认短语。
- Then：
  - 新盘替换缺失的硬盘并重建镜像，卡片显示“正在重建 52%”。重建在内核中进行，期间可以关闭页面；Host Agent 重启时重建继续，设备重启后重建从头开始，计划进入“需要处理”，重试会等它完成。
  - 重建完成后，降级期间只有一份的数据也转回镜像，再做一次 Scrub；期间卡片显示“正在恢复冗余”。
  - 卡片恢复“在线”，`volume_degraded` 消失。
  - 新盘比缺失的盘大时，多出的空间在重建后自动用上。
  - 新盘比缺失的盘小时不能选（`422 disk_too_small`）。剩下那块盘几乎没有未分配空间时，Btrfs 无法开始重建，计划失败并写明停在重建一步。

### M2：缺失的硬盘回来了

- Given：镜像降级期间写入过数据，之后原来那块盘被重新接上，例如数据线松了。
- When：重新接上后重启。
- Then：
  - 这块盘重新回到数据卷。运行中接回时，内核认出它但不再写它，卡片仍显示“缺少硬盘”，要重启后才恢复。
  - Host Agent 在后台把降级期间只有一份的数据转回镜像，再做一次校验，修复这块盘上过期的内容。
  - 卡片显示“正在恢复冗余”，完成后恢复“在线”。

### M2：扩容或条带少了一块硬盘

- Given：数据卷是扩容或条带，一块盘缺失。
- Then：
  - 数据卷离线，文件服务拒绝访问。
  - 系统健康为 `volume_offline`，并写明缺少哪块硬盘。
  - 不自动降级挂载；接回硬盘后恢复。
  - 硬盘确实损坏时，按运行手册以只读降级方式挂载并取回剩余文件；界面不提供这项操作。

### M3：更改冗余方式与移除硬盘

- Given：数据卷由两块及以上硬盘组成，状态在线，没有正在进行的转换。
- When：管理员在数据卷卡片选择“更改冗余方式…”或在某块盘上选择“移除…”。
- Then：
  - 可以在镜像、扩容、条带之间转换。已用空间放不下目标方式时，该选项不可选。
  - 移除硬盘的前提是剩下的盘放得下全部数据：先转为剩余盘数允许的方式，再移出数据并移除。
  - 两种操作都走计划、确认短语、后台转换的流程，进度显示在数据卷卡片上。
  - 从镜像改为扩容或条带时，确认页用红字写明冗余将失去。

## 边界与失败

- 只有管理员可以操作；成员直接调用接口返回 `403`。
- 向导除执行中以外的每一步都可以离开：
  - 生成计划前直接关闭；
  - 计划确认前后、执行前点“取消计划”或关闭按钮（`POST /api/v1/storage/plans/{planId}/cancel`，状态 `cancelled`），之后可以立即生成新计划；
  - 计划结束后点“完成”或“关闭”。

  取消的计划没有碰过任何硬盘。执行中可以关闭设置窗口或页面，见下文“执行在设备上进行”。
- 哪块盘属于数据卷、哪块盘正在使用，以内核为准。宿主机状态从 sysfs 的 `fs/btrfs/<uuid>/devices` 认出数据卷的每块成员盘，任何已挂载 Btrfs 的设备都算使用中。`lsblk` 的文件系统类型与 UUID 来自 udev 数据库，`btrfs device add` 之后它在重启前一直把新分区显示为空白；只按它判断，刚加入的盘会重新显示为“未使用”，并且可以被再次清除（[调查](../investigations/2026-10-20-added-disk-shown-unused-until-reboot.md)）。加盘后 Host Agent 还会让 udev 重新探测新分区。
- 同一时间只有一个有效计划：生成新计划会取消尚未执行的旧计划（页面刷新后界面不再记得它），只有执行中的计划会挡住新计划（`409 plan_state_conflict`）。数据卷正在转换、Btrfs 正在运行 balance（例如分散）、重建或缺少硬盘时，只能执行更换硬盘，其他计划返回 `409 volume_busy`；暂停或停下的分散不挡住加盘。生成计划之后 Host Agent 才开始转换或分散的，执行时产品服务再核对一次，计划进入 `needs_attention`；Host Agent 自己也在清除硬盘之前核对，自己的转换或分散在两次 balance 之间时同样拒绝（`the data volume is converting to another layout or spreading over its disks`），加盘期间不开始新的 balance。
- 哪些空间“用不上”由服务端按每块盘的大小与已分配量计算（[`Unusable`](../../internal/datavolume/layout.go)）：镜像能存的量（上表的可用容量）减去已存的量，再减去按两块盘配对还能分配出的量。不到容量的十分之一、且不到 2 GiB 时算作没有，因为 Btrfs 的数据块组是容量的十分之一、最大 1 GiB，balance 做不到更细。每块盘的已分配量来自 `btrfs filesystem show --raw`，sysfs 不提供；读不到、或有盘缺失时不计算，也不分散。
- 分散先把用了不到一半的块组打包（`btrfs balance start -dusage=50`），在原有硬盘上腾出整块的空间，再开始完整的数据 balance（`--full-balance -d`），Btrfs 把每个块组重新写到剩余空间最多的两块盘上。完整 balance 从最新的块组往前写，不回头处理写过的，Host Agent 每 30 秒量一次用不上的空间，一到零就取消它（`btrfs balance cancel`），所以只重写腾出空间需要的部分，不是整个数据卷。做完仍有用不上的空间时，Host Agent 把这时的硬盘（devid 与大小）记进卷标记的 `spreadStopped`，宿主机状态报告“停下”，直到硬盘变化或管理员点“继续分散”（清除记录）才再分散。
- 执行前，Host Agent 重新枚举并核对：
  - 新盘的身份，变化时返回 `disk_changed`；
  - 数据卷的文件系统 UUID、成员与冗余方式，变化时返回 `volume_changed`。
- 加盘计划第一次执行前，产品服务按刚读到的已用空间再核对一次容量（重试时，Host Agent 没有这次操作的记录就重新核对，已有记录则由它继续未完成的步骤）：文件已经放不进目标冗余方式时返回 `422 layout_too_small`，不碰硬盘，计划仍是“已确认”，到期前可以再次执行。已用空间读不全、或读数不能确定属于登记的数据卷时，不据此拒绝。
- 登记了一个数据卷、挂载点上却是另一个文件系统时，登记的数据卷显示“离线”，不套用另一个文件系统的容量、冗余与错误计数（[系统健康](system-health.md)）。
- 新盘加入后即属于数据卷，即使后台转换随后失败（例如空间不足或 I/O 错误）。目标冗余方式记在卷标记 `.a-nas-volume.json` 的 `layout` 中，Host Agent 在启动时和每 15 分钟检查一次，只转换还不在目标方式中的数据（`soft` 过滤），所以停下的转换会接着做。
- 转换停下时，卡片显示“转换为镜像已暂停”、已转换的比例，说明系统会自动继续、停下的原因记在“日志”的系统日志中，并提供“继续转换”（`POST /api/v1/volumes/{volumeId}/conversion`）立即再试。文件不丢，冗余以实际为准。
- 执行在设备上进行（[#165](https://github.com/zhongwater123/A-NAS/issues/165)）：
  - 关闭窗口、刷新页面、断网或重启产品服务都不会打断它。执行接口返回 `202` 与进行中的计划；向导显示进行到哪一步（清除硬盘、格式化、挂载、准备空间、加入数据卷），并写明可以关闭页面。页面回来时，存储页找回进行中的计划（`GET /api/v1/storage/plans`）并接着显示。
  - 首次执行或重试没有收到可用的回应时（断网、网关返回空错误，或回应不完整、不是这项计划），页面显示“执行结果待确认”并读取同一计划（`GET /api/v1/operations/{planId}`），读到之前不提供任何写操作，也从不自动重发；“刷新存储状态”再读一次，向导可以收起。读到执行中或已结束的计划就照常显示。读到的计划仍是“已确认”时，设备还没有开始执行它：页面说明这一点，由管理员再次执行、取消或在过期后重新开始。重复的执行请求不会让设备做两次。
  - 读不到未完成的计划列表时，存储页写明“无法读取未完成的存储操作”，点“刷新存储状态”重试。
  - 执行中 Host Agent 重启或断电时，计划进入 `needs_attention`，不自动重做。存储页显示“上次的存储操作没有完成”与停下的步骤，“查看并处理”打开向导，“重试”再次执行同一计划：设备再核对一次硬盘身份，已经完成的步骤不会重做。新卷挂载前从头清除并格式化，挂载后只补齐剩下的准备；已加入数据卷的硬盘不再清除。之后运行过的新计划取代它，提示随之消失。
  - 加盘时目标冗余方式在加入硬盘之前就记进卷标记；硬盘已经加入、进程却被杀时，Host Agent 的检查照样按它转换。
  - 转换阶段被中断时（停止 Host Agent 或关机会取消正在进行的 balance），由 Host Agent 的检查接着转换。
- 没有登记数据卷、设备上却挂载着一个（例如中断的初始化留下的）时，不能新建（`409 volume_exists`，“设备上已经有一个没有登记的数据卷……”），应重试留下它的那次计划来接管它。Host Agent 也拒绝覆盖指向其他数据卷的挂载配置：数据卷离线时用别的盘新建，会让原来的卷在下次开机时被遗忘、它的硬盘显示为未使用并可被清除。
- 容量取文件系统按冗余方式折算后的值。转换期间混合了两种方式，可用空间是估算；写入保留规则不变（容量的 5%，至少 10 GiB）。
- 容量不同的硬盘可以组合，可用容量按上表计算并在选择时显示。
- 计划、确认、执行写入活动日志；转换的开始、完成或停下写入 Host Agent 的系统日志。
- 冗余方式与容量估算在服务端决定；界面按同一公式显示，供选择时参考（[`layouts.ts`](../../web/src/settings/layouts.ts)）。
- 单盘数据卷从不记录目标冗余方式，也不显示转换：它的元数据是 `dup` 还是 `single` 取决于格式化它的 btrfs-progs 版本。

- 分散任务的设备分配量未知时，保留停止记录，不判定分散完成、不取消 balance；每次后台测量最多等待十秒，失败时留待下一次有效观测（[调查](../investigations/2026-11-09-spread-allocation-observation.md)）。

## 验收证据

M1：

- 存储服务（[`layout_test.go`](../../internal/storage/layout_test.go)）：两块盘默认镜像、冗余方式与硬盘数不符、加入硬盘的计划与容量、转换进度与 `volume_busy`、继续转换、已有文件放不进镜像、离线数据卷的成员不可清除、单盘时期存下的计划仍可读取。
- 加盘前的容量核对（[`add_capacity_test.go`](../../internal/storage/add_capacity_test.go)）：已用空间增长后拒绝并保留计划、读数不可用或属于另一个文件系统时不据此拒绝、核对期间计划被执行、取消或过期。
- 宿主机状态（[`datavolume_test.go`](../../internal/hoststate/linux/datavolume_test.go)、[`reader_test.go`](../../internal/hoststate/linux/reader_test.go) 的 `TestDeviceInUseOnlyForActiveStorageStacks`）：按文件系统 UUID 找到数据卷的每块盘、从 sysfs 读出各 profile 的用量与正在进行的 balance、只有正在使用的阵列、卷组、加密卷或 swap 才算使用中。
- Host Agent（[`volume_test.go`](../../internal/hostops/linux/volume_test.go)、[`volume_internal_test.go`](../../internal/hostops/linux/volume_internal_test.go)、[`volume_test.go`](../../internal/hoststate/agent/rootagent/volume_test.go)）：多盘格式化的命令与卷标记、新分区再清一次签名、身份变化或使用中的盘在任何命令前被拒绝、数据卷未挂载时不加盘、只转换不在目标方式中的数据、暂停的 balance 被恢复、IPC 文档的往返与校验。
- 接口契约（[`storage_test.go`](../../internal/httpapi/storage_test.go)）：两块盘的计划、确认、执行、数据卷列表与继续转换都符合 [OpenAPI](../../api/openapi.yaml)。
- React（[`StorageSection.test.tsx`](../../web/src/settings/StorageSection.test.tsx)、[`layouts.test.ts`](../../web/src/settings/layouts.test.ts)）：发现未使用的硬盘、旧数据与不合格原因、用途与冗余方式、带旧签名的计划、加入后的完成提示、转换进度与继续转换、两块盘新建时选择扩容。
- root 集成测试（[`root_volume_integration_test.go`](../../internal/hostops/linux/root_volume_integration_test.go)）：回环设备上的真实 Btrfs 单盘加入第二块后，按卷标记转为镜像。
- 实机：按[运行手册](../runbooks/add-a-disk-to-the-data-volume.md)在实验 NAS 上把 `sda` 加入数据卷并转为镜像，Scrub 没有错误。

执行在设备上进行（[#165](https://github.com/zhongwater123/A-NAS/issues/165)，[调查](../investigations/2026-10-21-storage-plan-bound-to-browser-request.md)）：

- 存储服务（[`operation_test.go`](../../internal/storage/operation_test.go)）：请求结束后计划接着运行并被跟随到结束、产品服务重启后接着跟随、Host Agent 没收到的计划进入 `needs_attention`、停下的计划交给 Host Agent 重试并接管它建出的卷、之后运行过的计划取代停下的计划、没有登记的数据卷挡住新建。
- Host Agent（[`volume_test.go`](../../internal/hostops/linux/volume_test.go)、[`volume_internal_test.go`](../../internal/hostops/linux/volume_internal_test.go)）：请求被取消后操作照常完成；在清除、格式化、挂载、准备每一步停下后，重启的 Host Agent 报告 `interrupted` 与步骤，重试只在卷挂载前重新清除与格式化；命令被杀后重试；拒绝不是本计划建出的卷与指向它的挂载配置；接管本计划建出的卷；加盘先记下冗余方式，硬盘加入后被杀，重试跳过已加入的硬盘；同一时间只运行一个操作，日志在重启后仍在；待定的冗余方式在设备齐全后生效。
- root 集成测试（[`root_volume_integration_test.go`](../../internal/hostops/linux/root_volume_integration_test.go)）：真实 Btrfs 上先记下镜像、再加入硬盘，检查把它转为镜像。
- 接口契约（[`storage_test.go`](../../internal/httpapi/storage_test.go)）与 Host Agent IPC（[`agent_test.go`](../../internal/hoststate/agent/rootagent/agent_test.go)）：执行返回 `202` 与步骤、`GET /api/v1/storage/plans`、`GET /v1/storage/operations/{planId}` 与错误码。
- React（[`StorageSection.test.tsx`](../../web/src/settings/StorageSection.test.tsx)）：页面回来后接着显示进行中的计划直到完成；停下的计划显示步骤并重试；重试再次停下时显示新的原因。
- 没有回应的执行：React（[`StorageSection.test.tsx`](../../web/src/settings/StorageSection.test.tsx) 的 `a plan run without an answer`）：只发送一次、只读取同一计划、读取失败与不可信的回应、收起向导后的概况、设备没有开始执行时再次执行、取消与重新开始、桌面关闭后不再读取；列表读取失败后的刷新。存储服务（[`operation_test.go`](../../internal/storage/operation_test.go) 的 `TestAPlanWhoseStartWasNotStoredStaysAsItWas`）：开始执行没能存下时，计划仍是“已确认”。

给多块硬盘组成的数据卷加盘：

- 计算“用不上”的空间（[`layout_test.go`](../../internal/datavolume/layout_test.go)）：两块满盘加一块空盘、原有硬盘有空间、一次加两块、一大两小、已经分散、扩容与条带、太少不必分散、小数据卷。
- 读出每块盘的分配（[`datavolume_test.go`](../../internal/hoststate/linux/datavolume_test.go) 的 `TestVolumeDevicesNeedEveryDeviceOfTheFilesystem` 与 [`FuzzBtrfsDevices`](../../internal/hoststate/linux/fuzz_test.go)）：另一个文件系统、缺盘、数量不符、sysfs 多出一块、分配量超过大小、重复的 devid；IPC 的往返与拒绝（[`volume_test.go`](../../internal/hoststate/agent/rootagent/volume_test.go)）。
- 存储服务（[`layout_test.go`](../../internal/storage/layout_test.go) 的 `TestDisksJoinAMirrorAsAMirror`、`TestAMirrorShowsTheSpaceItCannotUseYet` 与 `TestNoDiskJoinsWhileBtrfsBalances`）：拒绝改为扩容或条带、缺省保持镜像、原有硬盘有空间时只加盘、快满时计划多出分散、分散中、暂停与停下的显示、继续分散、分散完不再显示、只读的数据卷不显示分散；balance 进行中（空间已全部可用时也一样）既不生成也不执行加盘计划。
- Host Agent（[`volume_internal_test.go`](../../internal/hostops/linux/volume_internal_test.go)）：先打包再完整 balance、空间全部可用时取消 balance、只有镜像分散、做完仍用不上时记下硬盘并在重启后也不重试、硬盘变化后再分散、“继续分散”清除记录；转换、分散或 balance 进行中不清除硬盘也不加盘，加盘期间不开始分散。宿主机状态（[`datavolume_test.go`](../../internal/hoststate/linux/datavolume_test.go) 的 `TestVolumeDevicesAreReadOnceInAWhile`、[`volume_test.go`](../../internal/hoststate/agent/rootagent/volume_test.go) 的 `TestClientReadsWhetherSpreadingStopped`）：每块盘的分配按 30 秒缓存、读取带超时；刷新期间调用方取消或到期不更新缓存，下一次读取重新观测。命令自身超时或失败时仍缓存未知分配量。“停下”经 Host Agent 套接字传给产品服务。
- root 集成测试（[`root_volume_integration_test.go`](../../internal/hostops/linux/root_volume_integration_test.go) 的 `TestRootAMirrorSpreadsOntoAJoinedDisk`）：真实 Btrfs 上两块 1 GiB 盘的镜像加入一块 2 GiB 的盘，检查分散后全部空间可用，块组仍全是 RAID1。
- React（[`StorageSection.test.tsx`](../../web/src/settings/StorageSection.test.tsx)）：镜像加盘没有冗余方式这一步、显示加入前后的容量、计划请求不带冗余方式；分散暂停与停下的显示和继续分散；balance 进行中“设置用途…”不可用。

M2：

- systemd、udev 与 Btrfs 的实际行为（开机等盘、运行中掉盘、降级挂载、接回、更换、中断的更换）在 Debian 13 虚拟机上逐项验证，见[调查](../investigations/2026-11-06-mirror-missing-a-disk.md)。容器版系统测试没有 udev，测不到这些。
- Host Agent：
  - [`volume_test.go`](../../internal/hostops/linux/volume_test.go) 的 `TestEnsureMountUnitStopsBindingTheVolumeToOneDisk`：旧 mount unit 被改写为不随单块设备停止；
  - [`degraded_internal_test.go`](../../internal/hostops/linux/degraded_internal_test.go)：先只读挂上查看、卸载、记下、一次挂成读写；只有镜像、只缺一块、只在上次留下的盘上才挂载；记录读不出时不挂载；`btrfs replace status` 的解析。
- 宿主机状态：[`datavolume_test.go`](../../internal/hoststate/linux/datavolume_test.go) 的 `TestReadMissingDevicesCountsEveryWayADiskGoes`（缺盘的三种去向、重建中的目标盘）；[`assess_test.go`](../../internal/hoststate/assess_test.go) 的 `volume_degraded`。
- 存储服务：[`layout_test.go`](../../internal/storage/layout_test.go) 的 `TestAMirrorMissingADiskNamesItAndTakesNoOtherPlan`（缺盘时的状态与缺失硬盘、只接受更换、新盘不能更小、离线时同样列出缺失硬盘、恢复冗余中、执行更换）。
- React（[`StorageSection.test.tsx`](../../web/src/settings/StorageSection.test.tsx)）：缺盘的卡片与缺失硬盘、更换的完整流程（过小的盘不可选、核对、确认、执行）、重建进度到完成、`disk_too_small`、恢复冗余（有无转换）、离线的扩容列出缺失硬盘且没有更换入口。
- Fake 模式（[`devstorage_test.go`](../../cmd/anas-api/devstorage_test.go)）：`ANAS_FAKE_STORAGE=degraded` 下镜像缺盘、更换、恢复冗余到在线，扩容离线。
- 实机：按[镜像缺盘与更换硬盘](../runbooks/replace-a-mirror-disk.md)在实验 NAS 上：
  - 部署后重启一次，确认 mount unit 不再随单块设备停止；
  - 拔掉一块盘开机，确认降级挂载与健康告警；
  - 接回后确认冗余恢复；
  - 有空闲硬盘时验证更换。

M3 另需：移除硬盘的 root 集成测试。

## 关联

- 调查：[分散任务的未知观测与测量超时](../investigations/2026-11-09-spread-allocation-observation.md)、[镜像少了一块硬盘时 systemd、udev 与 Btrfs 的行为](../investigations/2026-11-06-mirror-missing-a-disk.md)
- ADR：[0025](../adr/0025-span-the-data-volume-across-disks-with-btrfs-profiles.md)（修订 [0007](../adr/0007-use-btrfs-sqlite-and-a-typed-privilege-boundary.md) 的单盘限制）
- 规格：[基础存储与共享](basic-storage-and-sharing.md#数据卷初始化)、[设置](settings.md)中的“存储”分区、[系统健康](system-health.md)
- 架构：[存储与文件架构](../architecture/storage-and-files.md)
- 代码：[`internal/storage/service.go`](../../internal/storage/service.go) 与 [`layout.go`](../../internal/datavolume/layout.go)（计划与冗余方式）、[`internal/hostops/linux/volume.go`](../../internal/hostops/linux/volume.go)（格式化、加盘、转换检查）、[`degraded.go`](../../internal/hostops/linux/degraded.go)（缺盘挂载、更换与恢复冗余）、[`internal/hoststate/linux/datavolume.go`](../../internal/hoststate/linux/datavolume.go)（数据卷观测）、[`cmd/anas-api/devstorage.go`](../../cmd/anas-api/devstorage.go)（fake 模式的模拟）、[`web/src/settings/StorageSection.tsx`](../../web/src/settings/StorageSection.tsx)
- 运行手册：[把硬盘加入数据卷](../runbooks/add-a-disk-to-the-data-volume.md)、[镜像缺盘与更换硬盘](../runbooks/replace-a-mirror-disk.md)
- 项目背景：[PROJECT_CONTEXT.md](../../PROJECT_CONTEXT.md) 的“增加第二块数据盘，用于验证镜像、掉盘、替换和重建”

# 启用相册服务

状态：partial（服务身份、存储与 IPC 已在 Experimental NAS 部署；用户功能验收待完成）
更新时间：2026-12-26

## 目的

在已运行统一身份（[ADR 0008](../adr/0008-use-unified-linux-identities-and-filesystem-acls.md)）的 Experimental NAS 上启用相册服务（[ADR 0011](../adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md)）。成功后：

- `anas-photos.service` 以 `a-nas-photos`（UID/GID 31000）运行；
- 数据卷上出现只属于该身份的 `photos` 子卷；
- 桌面“相册”不再提示“相册暂时不可用”。

## 前提与风险

- **权限**：管理员 root 会话。暂存制品使用日常账号 `anas-dev`。
- **目标**：
  - 主机名 `a-nas-dev`，使用前按 [SSH 运行手册](bootstrap-experimental-nas-ssh.md) 核对指纹。
  - 数据卷 UUID 与 [当前状态](../status/CURRENT.md) 记录一致，并已挂载到 `/srv/a-nas/data`。
- **前提**：设备已按 [实机配置手册](provision-v1.0.1-experimental-storage.md#升级到统一身份adr-0008) 升级到统一身份，账号 UID 在 20100–29999。
- **真实磁盘写入**：
  - Host Agent 在数据卷上创建 `photos` Btrfs 子卷，并为 `/srv/a-nas` 与 `/srv/a-nas/data` 各增加一条 `user:a-nas-photos:--x` ACL。
  - 它不分区、不格式化，也不改动任何空间。
- **风险**：
  - 产品服务单元新增 `SupplementaryGroups=a-nas-photos`，该组缺失时 `anas-api` 无法启动。
  - 实验期只上传可丢弃的测试照片；单盘 Btrfs 不是备份。
- **停止条件**（出现任一项立即停止）：
  - 主机或指纹不符，或数据卷 UUID、挂载与记录不一致。
  - UID 或 GID 31000 已被其他账号或组占用。
  - `a-nas` 的 `preinst` 报告账号或 ID 被占用（身份冲突），或 `a-nas-check` 报告 Host Agent 不能以用户身份启动文件 Worker（见 [issue #38 调查](../investigations/2026-10-08-host-agent-loses-setuid-under-systemd.md)）。
  - `anas-photos` 无法以 `a-nas-photos` 启动。
  - `photos` 不是 `a-nas-photos 0700`，或产品服务账号 `a-nas` 能列出它。

## 步骤

1. 在开发机对候选提交完整运行门禁、[系统测试](../development/testing.md#系统测试)和[相册服务冒烟](../development/testing.md#root-集成测试)，再按[部署 A-NAS 软件包](deploy-a-nas-packages.md)第 1–3 步发布并复制到 NAS。
   - 预期：`make release` 输出版本、签名密钥的指纹与 `a-nas-archive-keyring` 的 SHA-256。
   - 完成标准：NAS 上 `ls /var/local/a-nas-repository/dists` 列出 `dev`。
2. 核对固定身份未被占用。
   - 命令：`getent passwd 31000; getent group 31000; getent passwd a-nas-photos; getent group a-nas-photos`
   - 预期：四条均无输出；或者只出现 `a-nas-photos`，且 UID 与 GID 都是 31000。
   - 完成标准：没有其他名称占用 31000。否则停止，不得修改既有账号。
3. 核对数据卷与网卡。
   - 命令：`findmnt -T /srv/a-nas/data -o TARGET,SOURCE,FSTYPE,OPTIONS`、`grep '^ANAS_SMB_INTERFACE=' /etc/a-nas/site.conf`、`ip -brief link show dev <上一条的网卡>`
   - 完成标准：挂载为 `btrfs`，来源与记录的分区一致，网卡存在。
4. 按[部署 A-NAS 软件包](deploy-a-nas-packages.md)第 4–6 步安装。
   - 预期：`a-nas` 软件包完成以下动作：
     - `systemd-sysusers` 创建 `a-nas-photos`（UID/GID 31000）；
     - 带有并启用 `anas-photos.service`；
     - 单元中写明 `ANAS_PHOTOS_SOCKET`、`ANAS_PHOTO_SESSION_SOCKET` 与 `ANAS_PHOTO_SESSION_GROUP`；
     - `postinst` 重启 Host Agent、相册服务和产品服务。
   - 完成标准：`a-nas-check` 全部 `PASS`，其中 `anas-host-agent`、`anas-photos` 与 `anas-api` 均为 `active`。
   - 启动协调：Host Agent 与相册服务一同重启时，相册服务可能先记录一次 `photo store unavailable; waiting`；Host Agent 创建并授权 `photos` 子卷后，它必须自行进入 `photo service ready`，无需重启。只有持续等待或最终未 ready 才算失败。

## 验证

- **身份**：
  - `id a-nas-photos` 为 `uid=31000(a-nas-photos) gid=31000(a-nas-photos)`。
  - 产品服务带有 `a-nas-photos` 附加组：`systemctl show anas-api -p SupplementaryGroups` 含 `a-nas-photos`，且 `/proc/$(systemctl show -p MainPID --value anas-api)/status` 的 `Groups:` 含 31000。该组只由单元授予，`id a-nas` 中不会出现。
- **套接字**：`stat -c '%a %U:%G %n' /run/a-nas-photos /run/a-nas-photos/photos.sock /run/a-nas-sessions /run/a-nas-sessions/photos.sock` 依次输出：
  - `750 a-nas-photos:a-nas-photos`
  - `660 a-nas-photos:a-nas-photos`
  - `750 root:a-nas-photos`
  - `660 root:a-nas-photos`
- **存储**：
  - `btrfs subvolume show /srv/a-nas/data/photos` 成功。
  - `stat -c '%a %U:%G' /srv/a-nas/data/photos` 为 `700 a-nas-photos:a-nas-photos`。
  - `getfacl -p /srv/a-nas/data/photos` 只有 `user::rwx`、`group::---`、`other::---`。
  - `getfacl -p /srv/a-nas /srv/a-nas/data` 两者都含 `user:a-nas-photos:--x`。
  - `setpriv --reuid=a-nas-photos --regid=a-nas-photos --init-groups ls /srv/a-nas/data` 因权限失败（只能穿过，不能列出卷根）。
- **日志**：
  - `journalctl -u anas-photos -b --no-pager` 最终出现 `photo service ready`；允许启动竞态期间先出现一次 `photo store unavailable; waiting`，但不能持续等待。
  - `journalctl -u anas-host-agent -b --no-pager` 没有 `photo store repair failed`。
- **隔离**：
  - `setpriv --reuid=a-nas --regid=a-nas --init-groups ls /srv/a-nas/data/photos` 因权限失败。
  - `setpriv --reuid=a-nas-photos --regid=a-nas-photos --init-groups ls /srv/a-nas/data/spaces/shared` 因权限失败。
- **功能**：
  1. 管理员在本地控制台打开“相册”，上传一张测试 JPEG。约一分钟内缩略图出现，原图可以打开和下载。
  2. 另一成员登录后看不到这张私有照片。
  3. `systemctl restart anas-photos` 之后照片仍在。
  4. 后台日志没有 `photo media job failed`。
  5. 成员上传一张照片；管理员在“设置 → 用户与权限”（`173cbb5499ce` 及更早版本为“账号管理”）中对该成员选择“查看私有图库”，填写原因并输入自己的密码。管理员在相册中看到“只读查看 · <成员>”，可以浏览和下载，但没有修改或复制按钮。
  6. 成员下次登录看到“管理员……开启了对你私有图库的只读查看”通知；管理员点击“结束查看”后，该图库立即从列表消失。
  7. 文件管理中不会因此出现该成员的个人空间。
- **审计与对账**：用 `journalctl -u anas-photos` 查看启动时的 `photo store reconciled`。报告全为零时没有这条日志。`UnreferencedObjects`（JSON 中为 `unreferencedObjects`）表示盘上有原件但当前 Catalog 没有照片资产引用，`MissingObjects`（`missingObjects`）表示有引用却找不到原件。任一非零时会告警，差异仍在时下次打开还会报告。先保全整个 `photos` 子卷，再核对恢复点，不要据此删除文件。
- **数据库缺失**：日志出现 `photo catalog is missing or empty but the object store contains files` 时保留现场。相册会等待重试。按[软件包恢复手册](deploy-a-nas-packages.md#回滚或恢复)核对数据库和原件的备份时间，不要创建空库或清空对象目录。
- **数据卷故障**：相册服务每 2 秒复查存储区。数据卷离线、只读或被重新挂载时，日志出现 `photo store lost`，桌面相册提示“相册暂时不可用”，其余功能不受影响；卷恢复后相册服务会自行重新打开并记录 `photo service ready`，无需重启服务。若持续停留在不可用，按 `photo store unavailable; waiting` 中的原因排查数据卷，不要手动创建 `photos` 目录。

## 首次实机部署证据

2026-10-08，合并提交 `ed5368ba998e` 在 Experimental NAS 完成服务边界部署：

- 系统服务与 Kiosk 指向同一不可变 release，Docker、containerd、Container Agent、Host Agent、相册服务、Product Service、Kiosk 与 Samba 全部 active。
- `a-nas-photos` 使用固定 UID/GID 31000；照片存储为 `0700 a-nas-photos:a-nas-photos` 的 Btrfs 子卷。
- 相册 API socket 为 `0660 a-nas-photos:a-nas-photos`，会话查询 socket 为 `0660 root:a-nas-photos`；Product Service 不能列出照片存储，相册服务不能列出 Shared。
- 相册服务首次启动先因 Host Agent 尚未完成子卷准备记录等待，约一秒后自行进入 `photo service ready`；Host Agent 没有 `photo store repair failed`。
- 本节只证明身份、存储、IPC 与服务生命周期边界；“验证”中的上传、跨成员隔离、管理员查看、重启持久性和 20,000 张规模验收仍未完成。

## 回滚或恢复

- **只停用相册**：`systemctl disable --now anas-photos.service`。产品服务的相册接口返回 `photos_unavailable`，其他功能不受影响。
- **回到上一版本**：按[部署 A-NAS 软件包的回滚](deploy-a-nas-packages.md#回滚或恢复)退回。软件包的每个版本都带相册服务，`a-nas-photos` 账号与组保留；产品服务的单元含 `SupplementaryGroups=a-nas-photos`，删除这个组会让产品服务无法启动。
- **清除测试照片（不可逆）**：只在确认 `photos` 中只有可丢弃测试数据时执行。
  1. 停止相册服务。
  2. 执行 `btrfs subvolume delete /srv/a-nas/data/photos`。
  3. 账号仍存在时，Host Agent 会在下次启动时重建一个空的 `photos` 子卷。

## 关联

- 规格：[相册](../specs/photo-library.md)
- ADR：[0011 相册服务身份与 Catalog 授权](../adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md)、[0008 统一身份](../adr/0008-use-unified-linux-identities-and-filesystem-acls.md)
- 架构：[相册技术设计](../architecture/photo-library.md)、[存储与文件](../architecture/storage-and-files.md)
- 代码：[`anas-photos.service`](../../deploy/systemd/system/anas-photos.service)、[账号](../../deploy/sysusers.d/a-nas.conf)、[`a-nas` 的 `preinst`](../../deploy/debian/a-nas/DEBIAN/preinst)、[`internal/photoservice`](../../internal/photoservice/photoservice.go)、[`internal/hostops/linux/photos.go`](../../internal/hostops/linux/photos.go)
- 测试：[root 集成测试](../../internal/hostops/linux/root_photos_integration_test.go)
- 调查：[恢复旧 Catalog 后误删原件](../investigations/2026-12-26-photo-catalog-restore.md)

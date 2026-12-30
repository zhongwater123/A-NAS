# 相册恢复旧 Catalog 后，启动对账删除备份之后导入的原件

状态：resolved（临时图库、真实 SQLite 和文件系统已覆盖对账逻辑，不依赖设备硬件）
更新时间：2026-12-26

## 症状与影响

单独恢复旧的相册数据库后，新照片会从时间线消失。此前，启动对账还会永久删除这些照片的原件，即使随后找回正确的数据库，也无法再读出照片。若数据库丢失，范围可能扩大到全部图库。普通照片、动态照片的两份原件和视频共用这条清理路径。

## 最小复现与证据

在 Linux 的一次性测试目录中运行以下回归用例，无需操作设备。

```sh
go test ./internal/photos -run 'TestReconcileAfterCatalogRestore|TestOpenDoesNotInitializeOverExistingOriginals|TestReconcileKeepsObjectMetadata' -count=3
```

1. 导入一张私有照片，关库并保存 `catalog.db`。再向共享图库导入另一张照片，关库并保留这次的数据库。
2. 两份原件都留在原处，只换回第一份数据库。另一次实验移走数据库，模拟数据库缺失。
3. 在 `044709354` 的实现上，替换后和打开图库后两份原件都逐字节一致。执行 `Reconcile` 后，旧库场景丢失第二份，缺库场景丢失两份。两种情况各重复三次，旧报告的 `OrphanObjectsRemoved` 分别为 1 和 2，`MissingObjects` 均为 0。没有实机发生次数的数据。

## 根因与修复

[安装脚本](../../deploy/debian/a-nas/DEBIAN/preinst)会备份数据库。数据库副本与现有原件的时间点可能不同。旧对账逻辑先删除没有资产引用的对象行，再逐个删除未登记的原件，假定这些文件都来自中断的导入或清除。对象行被删除还会级联删除用户的文字更正。缺库时 SQLite 自动建库，所有原件都符合旧清理条件。

[打开图库](../../internal/photos/photos.go)现在会在缺库或零字节库且对象目录已有文件时停止初始化。[对账](../../internal/photos/reconcile.go)只报告原件差异，[相册服务](../../internal/photoservice/photoservice.go)记录数量告警。连续两次对账后，旧库看不到新资产，原件仍在。换回匹配的数据库后，原资产 ID 能读回全部字节。缺少资产行时已有的文字更正也能保留。

## 边界

中断的导入可能留下占用空间的原件。告警本身不能证明文件可以删除。正常清空回收站、到期清理和账号删除仍在事务确认最后一个引用消失后删除原件；没删完的按[事先写下的对象 ID](../architecture/photo-library.md#原图提交) 重试（[#1463](https://github.com/zhongwater123/A-NAS/issues/1463)）。彻底删除后一小时内又导入同一张照片，并在下一次维护之前单独换回更早的数据库，这份原件会按那次删除清掉。恢复旧数据库仍会回退资产归属、回收站状态和用户元数据，启动对账无法还原这些信息或已被物理删除的字节。

## 关联

- [相册规格](../specs/photo-library.md)和[原图提交](../architecture/photo-library.md#原图提交)
- [ADR 0011 受管图库与 Catalog](../adr/0011-run-the-photo-library-as-a-dedicated-service-identity.md)
- [软件包回滚或恢复](../runbooks/deploy-a-nas-packages.md#回滚或恢复)和[相册验证](../runbooks/enable-photo-service.md#验证)
- [回归测试](../../internal/photos/reconcile_test.go)和[正常清除](../../internal/photos/assets.go)

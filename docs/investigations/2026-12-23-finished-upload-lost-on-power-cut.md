# 显示“已完成”的上传在断电后消失

状态：resolved（在一次性容器的 Btrfs 镜像上模拟断电验证，未在设备上断电）
更新时间：2026-12-23

## 症状与影响

上传完成、浏览器已报告成功后的约 30 秒内断电，重新开机后目标文件夹里没有这个文件，只剩隐藏的临时文件 `.a-nas-upload-*`；目录整理在 10 分钟后把它当作残片删除。用户可能已经删掉手机或电脑上的原件。

## 观察事实

- 提交上传时先对临时文件 `fsync`，再改名。`fsync` 保证的是当时的名称和内容；之后的改名只在内存中的 Btrfs 事务里，默认最多 30 秒后才写入磁盘。
- 模拟断电：在 256 MiB 的 Btrfs 镜像上按产品的顺序保存 4 MiB 文件，改名后立即复制镜像文件，再挂载这份复制品。

  | 改名之后 | 新建 | 刚建好的子文件夹 | 替换同名文件 | 只可写不可列的文件夹 |
  |---|---|---|---|---|
  | 不再同步（原行为） | 只有临时文件 | 只有临时文件 | 只有临时文件，原文件仍在原名下 | 只有临时文件 |
  | 再对同一描述符 `fsync` 一次 | 文件完整，修改时间保留 | 同左 | 同左，原文件在回收站 | 同左 |
  | 对所在文件夹 `fsync` | 同上 | 同上 | 同上 | 同上 |

## 根因

改名没有落盘就报告完成。

## 修复与回归证据

- 改名后对仍打开的文件再 `fsync` 一次，然后才报告完成。产品服务本来就持有这个描述符，所以不给以 root 运行的文件代理增加操作，也不要求用户能列出目标文件夹；这两点是没有选择“对文件夹 `fsync`”的原因。
- 第一次 `fsync` 失败的上传不再重试：内核可能已丢弃写不下去的数据页，下一次 `fsync` 仍会报告成功。第二次失败时文件已有真实名称，但不保证断电后还在，传输记录提示核对目标文件夹。
- [测试](../../internal/files/upload_durability_test.go)固定两次同步的顺序与失败时的结果。测试无法断电，磁盘上的效果由上表的模拟证明。

## 重新验证

只在一次性的特权容器中运行（镜像里要有 `btrfs-progs` 与 Python），不要对真实数据卷执行：

```sh
truncate -s 256M disk.img && mkfs.btrfs -q disk.img && mkdir vol after
mount -o loop,noatime,compress=zstd:3 disk.img vol && btrfs subvolume create vol/space && sync
python3 - <<'PY'
import os
fd = os.open("vol/space/.a-nas-upload-1", os.O_CREAT | os.O_RDWR)
os.write(fd, os.urandom(4 << 20)); os.fsync(fd)
os.rename("vol/space/.a-nas-upload-1", "vol/space/holiday.mp4")
os.fsync(fd)  # 去掉这一行即为原行为
PY
cp disk.img cut.img && umount vol && btrfs device scan --forget
mount -o loop cut.img after && find after -type f && umount after
```

## 后续工作

- 相册导入、编辑器保存、复制与移动等其他“先写临时文件再改名”的路径没有在这次检查。

## 关联

- 规格：[传输中心](../specs/transfer-center.md#边界与失败)
- ADR：[0019](../adr/0019-resume-uploads-over-tus-with-broker-held-files.md)
- 代码：[提交上传](../../internal/files/upload.go)

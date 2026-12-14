# 0043：墨水屏的“回忆”由家庭服务凭进程身份向相册取，相册把公共屏当作一种调用者授权

状态：proposed（2026-12-14 起草；行为见[墨水屏第二批规格](../specs/eink-screens-second-batch.md#回忆)与[相册回忆的出口](../architecture/photo-memories.md#出口)）

墨水屏的“回忆”岗位要放相册里往年今天的照片。屏没有账号，由家庭服务替它向相册要；而 [ADR 0029](0029-keep-the-baby-as-a-profile-and-channel-photos-in-the-shared-library.md) 定下家庭服务问相册时只带读者的会话、由相册按自己的 Policy 授权，屏背后却没有读者。我们决定：相册在 Policy 里加一种不属于任何成员的调用者“公共屏”，它只看主人放上公共屏的图库、只看照片、什么也不能改；读口是相册主套接字上一条不要会话的内部路径，只回答家庭服务的进程。

## 决定

1. **公共屏是 Policy 里的一种调用者，不是成员。** 只看打开了“回忆上公共屏”的图库；不经管理员身份、不经查看授权；不看视频；不能添加、导入、修改或删除；也不当作成员读回忆（`memoryReader` 为假）。它只在相册内部为这一次读取而建，没有人能以它的身份登录。
2. **哪段回忆、哪些照片能上屏，仍由相册的出口决定**（[出口](../architecture/photo-memories.md#出口)）：图库主人打开了“回忆上公共屏”；不放人物回忆；遵守所有成员的隐藏决定；早上 5 点到 10 点不放有人脸的照片；后来才判定为敏感的照片不放。几个图库都打开时，取当天分数最高的一段。家庭服务只拿到标题、理由、张数和一张缩略图，不保存。
3. **读口 `GET /internal/photos/screen-memory` 在相册主套接字上，不要会话。** 主套接字记录对端进程的 UID，这条路径只回答家庭服务的 UID（31002），其他进程一律 `403`，带着成员的会话也一样。产品服务只把 `/api/v1/photos` 转给浏览器，这条路径到不了浏览器。开发模式在同一进程里直接调用。
4. **画面由家庭服务画。** 缩略图从中间裁成方形，用 Floyd–Steinberg 误差扩散抖动成黑白点，放在屏的左边；标题、理由和张数在右边。画面编号由回忆、封面和屏上的字决定，换了封面（例如早上去掉有人脸的那张）屏就重画。

## 后果

- 截获一块屏的令牌的人能看到当天上屏的那张封面（黑白）和标题，只限主人放上公共屏的图库；和待办一样，碰不到 NAS 的其他功能。
- 家庭服务的进程被攻破时，能读到所有放上公共屏的回忆的封面；读不到没放上公共屏的图库，也读不到视频和别的照片。
- 相册多了一种调用者，以后加的授权检查要把它考虑进去；`policy.go` 的现有检查都按最小权限对待它，测试逐条核对（`memoryexit_internal_test.go`）。
- 主套接字开始在每个连接上记录对端 UID，开销可以忽略。
- 相册服务不可用时，回忆屏的设备接口回 `503`，屏按连不上处理，和数据卷离线一样。

## 未选择

- **家庭服务带某个成员（例如添加这块屏的管理员）的会话去取：** 屏上会出现只有那位成员能看的东西，账号停用或换人时屏跟着变；家庭服务还要长期持有某个人的会话。
- **相册另开一个只给家庭服务的套接字（照 [ADR 0038](0038-keep-montage-media-in-the-photo-library.md) 的授权套接字）：** 多一个 systemd socket 和一组权限，换来的只是少一处对端检查；家庭服务本来就在 `a-nas-photos` 组里连主套接字。
- **家庭服务按标题和照片自己判断能不能上屏：** 违背 ADR 0029 的“家庭中心从不决定谁能看哪张照片”。
- **屏直接向相册要图：** 屏的令牌归家庭服务（[ADR 0042](0042-let-eink-screens-read-their-picture-with-device-tokens-the-family-service-keeps.md)），相册不认设备令牌，也不该知道有哪几块屏。

## 关联

- [墨水屏第二批规格](../specs/eink-screens-second-batch.md#回忆)、[相册回忆](../architecture/photo-memories.md#出口)、[ADR 0029](0029-keep-the-baby-as-a-profile-and-channel-photos-in-the-shared-library.md)、[ADR 0042](0042-let-eink-screens-read-their-picture-with-device-tokens-the-family-service-keeps.md)
- 代码：[公共屏的授权](../../internal/photos/policy.go)、[取当天上屏的回忆](../../internal/photos/memoryexit.go)、[读口](../../internal/photosapi/screen.go)、[只回答家庭服务](../../internal/photoservice/photoservice.go)、[回忆屏的字](../../internal/family/eink_memory.go)、[抖动与版式](../../internal/eink/memory.go)
- 测试：[公共屏的授权](../../internal/photos/memoryexit_internal_test.go)、[上屏的规则](../../internal/photos/memoryscreen_test.go)、[一年的隐私闸门](../../internal/photos/memorygate_test.go)、[只回答家庭服务](../../internal/photoservice/screen_test.go)、[回忆屏](../../internal/familyapi/eink_memory_test.go)、[抖动与版式](../../internal/eink/memory_test.go)

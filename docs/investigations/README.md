# 调查记录

调查记录保存复杂缺陷的证据链，使后续会话不必重复排查。根因不能由报错直接看出、问题跨越组件边界、曾出现错误假设或可能复发时创建记录；简单拼写和局部显然错误只由测试与提交记录覆盖。

## 索引

- [2026-12-30：成片在 Safari 里“一下卡点一下不卡点”，配乐从错的位置开始放](2026-12-30-venus-song-seek-in-safari.md)
- [2026-12-26：相册恢复旧 Catalog 后，启动对账删除备份之后导入的原件](2026-12-26-photo-catalog-restore.md)
- [2026-12-25：下载停在一次写入中途，浏览器从已收到的位置续传被拒绝](2026-12-25-download-resume-during-write.md)
- [2026-12-28：文件替换、跨空间剪切与快照恢复的完成条件](2026-12-28-file-operation-integrity.md)
- [2026-12-23：显示“已完成”的上传在断电后消失](2026-12-23-finished-upload-lost-on-power-cut.md)
- [2026-12-16：AI Worker 恢复测试偶尔多算一个描述符](2026-12-16-worker-recovery-socket-count.md)
- [2026-12-16：全量包清单读取失败引发误回退](2026-12-16-interrupted-install-package-list.md)
- [2026-12-15：读取容器日志拖延安装失败后的回滚](2026-12-15-app-logs-delay-rollback.md)
- [2026-12-11：添加素材上限测试在等作品卡片时超时](2026-12-11-videocut-file-limit-test-times-out.md)
- [2026-12-08：剪辑中心在不同节拍播放了重叠画面，用完节拍后候选全空](2026-12-08-videocut-source-windows.md)
- [2026-12-06：向量索引的就绪脚本把启动中的 Qdrant 当成已退出](2026-12-06-vector-readiness-takes-a-starting-qdrant-for-exited.md)
- [2026-12-04：相册上传后的照片没有位置或拍摄时间](2026-12-04-photo-upload-loses-location-and-time.md)
- [2026-12-02：伙伴的透明视频盖住毛玻璃时出现亮带](2026-12-02-companion-light-band-over-blur.md)
- [2026-12-01：agent 开着的 MCP 监听流让共享工作区服务停止时等满 15 秒，并以失败退出](2026-12-01-workspace-stop-held-by-mcp-listen-streams.md)
- [2026-11-30：smbd 没起来时 Host Agent 也起不来：沙箱要的 /run/samba 由 smbd 创建](2026-11-30-host-agent-needs-run-samba-before-smbd.md)
- [2026-11-30：问题反馈面板晚到时，测试在焦点移入之前断言](2026-11-30-feedback-focus-after-lazy-panel.md)
- [2026-11-25：就绪脚本让失败的启动与启动中的停止各等满超时](2026-11-25-readiness-scripts-wait-out-timeouts.md)
- [2026-11-24：助手目录写满配额时 Hermes 被 SIGBUS 结束](2026-11-24-assistant-hermes-sigbus-at-quota.md)
- [2026-11-20：媒体 Worker 拒绝描述符过多的请求时，客户端偶发报“不可用”](2026-11-20-refused-worker-request-broken-pipe.md)
- [2026-11-19：伙伴的“这一步完成”测试与阶段合并的 5 秒赛跑](2026-11-19-companion-step-done-test-races-the-stage-merge.md)
- [2026-11-19：剪辑任务在实验 NAS 上先停在“等待分析”，再停在“等待 VNAS”](2026-11-19-montage-job-stalls-on-the-experimental-nas.md)
- [2026-11-18：向量索引测试在 gRPC 发布 Ready 状态前断言预热完成](2026-11-18-vectorindex-ready-observation.md)
- [2026-11-18：助手确认卡片把非法 UTF-8 后缀与旧二进制内容当成完整预览](2026-11-18-assistant-change-preview.md)
- [2026-11-18：助手更改的复制大小与确认副本漏计保留容量](2026-11-18-assistant-change-capacity.md)
- [2026-11-18：RK3588 GNOME 自动休眠使 USB 网页入口失联](2026-11-18-rk3588-automatic-suspend.md)
- [2026-11-18：RK3588 候选系统首次引导的扩容与 USB 单元失败](2026-11-18-rk3588-bootstrap-services.md)
- [2026-11-18：RK3588 recovery 的大文件字节计数回绕](2026-11-18-rk3588-recovery-large-file-count.md)
- [2026-11-18：RK3588 未联网重启后 Host Agent 缺运行目录](2026-11-18-rk3588-offline-host-agent-start.md)
- [2026-11-17：imaging 在自己的 goroutine 里 panic，服务进程随之退出](2026-11-17-imaging-panics-end-the-process.md)
- [2026-11-16：更新单元退出时遗漏已受理的请求](2026-11-16-system-update-request-handoff.md)
- [2026-11-12：Docker 的地址池保护必须跨产品回滚保留](2026-11-12-docker-policy-survives-product-rollback.md)
- [2026-11-09：hwmon 属性截断与异常 SMART 温度](2026-11-09-hwmon-truncation-and-smart-temperature.md)
- [2026-11-09：音乐扫描刚结束时，状态报告“空闲”却带着扫描前的歌曲数与版本号](2026-11-09-music-status-idle-with-stale-count.md)
- [2026-11-09：分散任务把未知分配量当成完成，后台测量没有超时](2026-11-09-spread-allocation-observation.md)
- [2026-11-06：镜像少了一块硬盘时 systemd、udev 与 Btrfs 的行为](2026-11-06-mirror-missing-a-disk.md)
- [2026-11-05：家庭中心数据一致性与清理](2026-11-05-family-data-integrity.md)
- [2026-11-05：网页搜索的隐藏暂停、跨分类绕过与并发积压](2026-11-05-web-search-website-pacing.md)
- [2026-11-04：建卷测试结束后旧执行器仍写操作日志，竞态检测作业偶发失败](2026-11-04-volume-test-writes-after-cleanup.md)
- [2026-11-04：重启后 smbd 早于 DHCP 地址启动，只监听回环](2026-11-04-smbd-starts-before-dhcp-address.md)
- [2026-11-04：一次失败让网页分类的引擎全部暂停 5 分钟](2026-11-04-web-engines-suspended-after-one-bad-moment.md)
- [2026-11-04：产品服务重启后两秒内新建的分享显示“已撤回”](2026-11-04-share-bridge-generation-window.md)
- [2026-11-04：并发登录绕过退避与密码计算内存边界](2026-11-04-sign-in-admission-and-memory.md)
- [2026-11-03：停用助手被保活的成员时返回 503](2026-11-03-assistant-disable-start-race.md)
- [2026-11-03：经局域网 HTTP 打开时，家庭中心添加宝宝后窗口无法显示](2026-11-03-family-window-fails-over-lan-http.md)
- [2026-10-28：镜像仓库一次限流就让应用安装失败](2026-10-28-registry-rate-limit-failed-install.md)
- [2026-10-27：Agent空间 保留目录未受保护，链接扩大 Landlock 可写范围](2026-10-27-agent-space-policy-directories.md)
- [2026-10-28：分享历史导致重复 IPC，最小化窗口仍下载完整对话](2026-10-28-share-history-polling.md)
- [2026-10-27：跨空间移动丢失复制期间到达的内容与修改时间](2026-10-27-cross-space-move-lost-source-changes.md)
- [2026-10-27：助手定时任务的成员文件与停用隔离](2026-10-27-assistant-cron-waker-member-isolation.md)
- [2026-10-27：应用日志与卸载残留持续占用系统盘](2026-10-27-app-system-disk-growth.md)
- [2026-10-27：应用安装拒绝发生在宿主机准备之后](2026-10-27-app-install-preparation-order.md)

- [2026-10-06：Host Agent 无法创建运行时 Socket](2026-10-06-host-agent-runtime-directory.md)
- [2026-10-06：本地 Kiosk 可进入通用 Chromium 界面](2026-10-06-kiosk-browser-confinement.md)
- [2026-10-06：桌面时钟持续落后于系统时间](2026-10-06-system-clock-drift-and-network-sync.md)
- [2026-10-07：空白磁盘计划导致本地桌面蓝屏](2026-10-07-blank-disk-plan-ui-crash.md)
- [2026-10-07：数据卷空间权限阻断文件闭环](2026-10-07-data-volume-space-permissions.md)
- [2026-10-07：首次管理员创建在 Samba 系统账号边界失败](2026-10-07-samba-account-sandbox.md)
- [2026-10-07：RC 激活与回滚后用户 API 无法启动](2026-10-07-user-service-state-directory.md)
- [2026-10-08：ADR 0008 首次升级时 Host Agent 无法启动](2026-10-08-adr0008-bootstrap-private-acl.md)
- [2026-10-08：Experimental NAS 的 Docker 与应用中心保持禁用](2026-10-08-experimental-nas-containers-disabled.md)
- [2026-10-08：Host Agent 在 systemd 沙箱下丢失 CAP_SETUID](2026-10-08-host-agent-loses-setuid-under-systemd.md)
- [2026-10-08：OpenList 安装后因数据目录权限反复重启](2026-10-08-openlist-runtime-identity.md)
- [2026-10-09：安装 Immich 后内网 WiFi 客户端全部无法访问 NAS](2026-10-09-app-network-cut-off-wifi-clients.md)
- [2026-10-09：本地控制台过夜后显示“连接中断”，需重启恢复](2026-10-09-local-console-disconnected-after-session-expiry.md)
- [2026-10-09：Debian 的 Compose 2.26.1 把应用的整个卷挂进容器](2026-10-09-old-compose-mounted-whole-app-volumes.md)
- [2026-10-13：AI Worker 留着被取消的检测会话，内存涨到上限](2026-10-13-ai-worker-kept-cancelled-detector-sessions.md)
- [2026-10-13：闲时检测只用了约 1 个核](2026-10-13-idle-detection-used-one-core.md)
- [2026-10-13：评估把 Open Images 的大部分“有”读成了“没有”](2026-10-13-open-images-positives-read-as-absent.md)
- [2026-10-14：应用容器拿不到共享空间的组权限，root 镜像绕过 ACL](2026-10-14-app-containers-and-the-shared-acl.md)
- [2026-10-14：文件管理没有视频缩略图，HEIC 照片不能预览](2026-10-14-file-media-previews.md)
- [2026-10-14：视频缩略图重访重复解码与队列阻塞](2026-10-14-file-preview-cache.md)
- [2026-10-14：Apple Live Photo 配对标识被 EXIF 库遗漏](2026-10-14-live-photo-identifiers.md)
- [2026-10-15：Host Agent 每次请求都读 SMART，读盘超时被杀](2026-10-15-host-agent-smart-on-every-request.md)
- [2026-10-15：剧集改名与旧扫描交错导致身份丢失](2026-10-15-media-rename-scan-race.md)
- [2026-10-15：分享接入后的会话目录权限与服务恢复](2026-10-15-member-sharing-service-startup.md)
- [2026-10-16：局域网 HTTP 点击发送分享无反应](2026-10-16-member-sharing-http-send.md)
- [2026-10-20：加入数据卷的硬盘在重启前仍显示为未使用](2026-10-20-added-disk-shown-unused-until-reboot.md)
- [2026-10-20：VNAS 自建的技能不出现在“记忆”中](2026-10-20-assistant-skills-hidden-by-name.md)
- [2026-10-21：安装失败的应用显示为“已安装”，容器代理重启打断安装](2026-10-21-failed-app-install-shown-as-installed.md)
- [2026-10-21：一处故障让 Host Agent 的全部入口失效](2026-10-21-host-agent-single-failures-stop-everything.md)
- [2026-10-21：FFmpeg Worker 短暂不可用让 HEIC 与视频的缩略图和 AI 永久失败](2026-10-21-media-worker-shared-budget.md)
- [2026-10-21：快照清单超过 1 MiB 即失败，并留下孤儿子卷](2026-10-21-snapshot-listing-cut-at-one-mebibyte.md)
- [2026-10-21：过期的目录对账扫描改写回收站行，文件夹无法恢复](2026-10-21-stale-reconcile-scan-rewrote-trash-rows.md)
- [2026-10-21：存储计划执行绑定浏览器请求，被打断的建卷无法恢复](2026-10-21-storage-plan-bound-to-browser-request.md)
- [2026-10-21：VNAS 长对话中窗口崩溃，回答过的确认卡片堆在输入框上方](2026-10-21-vnas-window-crash-and-stacked-cards.md)
- [2026-10-21：每次列目录对账整个空间，大空间下列目录与影视扫描以十秒计](2026-10-21-whole-space-reconcile-scale.md)
- [2026-10-26：旧目录响应覆盖当前文件列表，重命名变成移动](2026-10-26-file-listing-navigation-race.md)
- [2026-10-26：相册进程内解码超过服务内存上限](2026-10-26-photo-decode-memory-budget.md)
- [2026-10-26：smbstatus 的告警混进 JSON，禁用账号与启动时的身份同步失败](2026-10-26-smbstatus-warning-fails-identity-sync.md)
- [2026-10-26：未识别块设备阻断整次宿主机观测](2026-10-26-unidentified-device-blocks-host-state.md)

- [2026-10-28：保存快照保留设置后，后台仍按旧策略删除快照](2026-10-28-snapshot-retention-policy-race.md)
- [2026-10-28：本机屏幕播放屏保时占用约 1.4 个核](2026-10-28-screensaver-video-cpu.md)
- [2026-11-30：Web 恢复回收站文件后，已连接的 Windows SMB 会话仍读到旧目录](2026-11-30-smb-directory-cache-after-web-restore.md)
- [2026-12-08：成片页切镜时丢掉预载画面](2026-12-08-videocut-preview-seeks.md)


## 状态

每篇调查的状态只写在文件标题下的“状态：”一行，索引不重复。状态以下列词开头，其后可以补充说明：

- `open`：仍在调查，或已暂缓。
- `fixed`：修复已合并，等待在实验 NAS 上证实。[已部署功能的实机验收手册](../runbooks/accept-features-on-experimental-nas.md)中有链接到这篇调查的核对项；修复是否已部署，对照[当前状态](../status/CURRENT.md)的“已部署”一行。
- `resolved`：已在实机证实；或者实机没有可补充的证据（例如问题只取决于文件内容，回归测试已完整复现），并在状态行写明原因。
- `superseded`：被后来的决定或调查取代，并链接替代项。

`make docs-check` 检查索引收录了每篇调查且不带状态、状态行以上述词开头，以及每篇 `fixed` 的调查都被验收手册链接。列出所有待验收的调查：`grep -l '^状态：fixed' docs/investigations/*.md`。


## 使用方式

从 [`_TEMPLATE.md`](_TEMPLATE.md) 创建 `YYYY-MM-DD-short-title.md`。调查期间持续区分观察事实和假设；解决后必须记录根因、修复机制和回归证据。

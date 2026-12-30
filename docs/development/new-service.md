# 新增后台服务的清单

一个以自己的 Linux 身份运行、在数据卷上有自己数据的服务，要改的地方散在十几个目录里，漏一处往往到升级或回滚时才发现。这里按共享工作区（`anas-workspace`，[提交 `3d0f25c34`](https://github.com/zhongwater123/A-NAS/commit/3d0f25c34)，30 个文件）整理。

## 先做

- 写 ADR：身份、数据归谁、有没有网络、谁能连它的套接字。先例是 [ADR 0023](../adr/0023-isolate-member-share-copies-in-a-dedicated-service.md)、[ADR 0029](../adr/0029-keep-the-baby-as-a-profile-and-channel-photos-in-the-shared-library.md) 与 [ADR 0040](../adr/0040-let-members-agents-edit-shared-pages-through-agent-tokens.md)。
- 读 [deploy/AGENTS.md](../../deploy/AGENTS.md)；要 Host Agent 做事时，再读 [internal/hostops/AGENTS.md](../../internal/hostops/AGENTS.md)。
- 列出最像的那个服务出现在哪里，逐个文件对照。代码会变，以这条命令的结果为准，下表帮助理解每一处的作用：

  ```bash
  git grep -l -e anas-workspace -e a-nas-workspace -- ':!docs/status' ':!docs/investigations'
  ```

  没有数据卷数据的服务对照 `anas-search`。

## 要改的地方

| 方面 | 位置 | 加什么 |
|---|---|---|
| 身份 | [`deploy/sysusers.d/a-nas.conf`](../../deploy/sysusers.d/a-nas.conf)、[`internal/accountid/identity.go`](../../internal/accountid/identity.go) | 账号与固定的 UID；数据卷上的文件属于它，编号定了不再变 |
| 单元 | `deploy/systemd/system/<服务>.service`、[`scripts/build-packages.sh`](../../scripts/build-packages.sh) | 沙箱与就绪检查；把单元列入软件包 |
| 相连的单元 | `anas-api.service`、`anas-host-agent.service` | 产品服务连它的附加组；Host Agent 为它提供会话查询的套接字与运行目录 |
| 配置与入口 | [`cmd/anas-api/config.go`](../../cmd/anas-api/config.go)、[`cmd/anas-host-agent/main.go`](../../cmd/anas-host-agent/main.go) | 套接字与目录的变量；启动会话查询，定时修复子卷 |
| 数据卷 | [`internal/hostops/linux`](../../internal/hostops/linux/photos.go) | 创建子卷，修复属主与权限 |
| 安装与升级 | `deploy/debian/a-nas/DEBIAN/` 的 `preinst`、`postinst`、`prerm` | 核对账号编号；升级前停下服务并复制数据库；装好后启动；回滚前停下 |
| 系统更新 | [`internal/systemupdate/updater/service.go`](../../internal/systemupdate/updater/service.go) | 更新失败还原时停下、恢复数据库、再启动 |
| 装后检查 | [`deploy/site/a-nas-check.sh`](../../deploy/site/a-nas-check.sh) | 账号、单元与数据库打开的检查 |
| 日志 | [`internal/systemlog/systemlog.go`](../../internal/systemlog/systemlog.go)、`api/components/logs.yaml`、`web/src/settings/logs/api.ts` | 让管理员能在设置里看它的日志；改契约后运行 `make api` |
| 账号删除 | [账号停用与删除](../specs/account-enable-and-delete.md) | 成员删除后，它保存的内容留哪些、清哪些 |
| 检查 | `Makefile` 的 `ops-check`、[`scripts/test_preinst_backups.py`](../../scripts/test_preinst_backups.py)、[`scripts/system-test.sh`](../../scripts/system-test.sh) 与 `scripts/lib/system-test-*.sh` | 钉住单元的约定行；升级前的复制；沙箱、套接字、只读数据卷、升级与回滚 |
| 文档 | [README 的单元表](../../README.md#架构)、[架构总览](../architecture/OVERVIEW.md)、[部署手册](../runbooks/deploy-a-nas-packages.md)的恢复步骤、[日志规格](../specs/logs.md)，以及这个服务自己的规格与技术设计 | 职责、数据流、从副本恢复的命令 |

## 验证

- `make check`，再按 [system-test](../../.agents/skills/system-test/SKILL.md) 跑系统测试：沙箱、权限、升级与回滚只有它查得到。
- 重新运行上面的 `git grep`，把服务名换成新服务，与参照服务的结果比较；少的文件逐个说明为什么不需要。

## 关联

- [大改动](large-changes.md)：几个进程接力的功能怎样推进
- [deploy/AGENTS.md](../../deploy/AGENTS.md)

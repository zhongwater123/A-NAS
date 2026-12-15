# 读取容器日志拖延安装失败后的回滚

状态：fixed，诊断命令已加时限，Docker 迟迟不退出的原因未确认
更新时间：2026-12-15

## 症状与影响

[主线 f537d08c4 的系统测试](https://github.com/zhongwater123/A-NAS/actions/runs/49502008933/job/152394636318)在真实 Docker 测试中运行满 10 分钟。正常安装分支通过，模拟启动失败后的回滚分支运行了 9 分 23 秒。此时测试仍在等任务结束，安装协程停在调用 Compose 读取日志的位置。没有证据表明是日志量、容器状态或执行器中的哪一项导致等待。

## 复现与边界

运行 `go test ./internal/appstore/engine -run TestInstallFailsWhenAContainerKeepsRestarting`。模拟容器不断重启，记录日志命令拿到的上下文截止时间。修复前此时还能等待约 30 分钟，即整个安装的剩余时间；在它结束前，回滚不会开始。该测试能复现时限问题，不能确定这次 Docker 阻塞的具体原因。

诊断命令现在最多获得 10 秒。安装本身停止时它也跟着停止。命令退出后仍可能等待管道关闭，命令执行器另设 10 秒等待上限。清理沿用独立的时限。真实 Docker 测试还检查容器、匿名卷、命名卷和应用数据，不能仅凭提前停止取日志判断清理成功。

## 关联

- [应用中心规格](../specs/app-center.md)
- [容器代理](../../internal/appstore/engine/engine.go)
- [模拟回滚](../../internal/appstore/engine/engine_test.go)与[真实 Docker 回滚](../../internal/appstore/engine/cleanup_docker_integration_test.go)

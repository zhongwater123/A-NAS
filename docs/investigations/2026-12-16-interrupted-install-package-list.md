# 全量包清单读取失败引发误回退

状态：resolved（模拟主机回归通过，未在设备上中断安装）
更新时间：2026-12-16

## 复现

在 `38ff220d2` 的更新服务测试里，将状态置为从版本 1 安装版本 2，保存安装前的包清单摘要，保持所有包不变。让修复、审计和单包查询成功，只让包含 `binary:Package` 的全量查询返回退出码 2。模拟主机收到重装版本 1 的请求，更新器进入 `rolled-back`，版本 2 被拒绝。

## 原因与验证

单包查询发现旧版本后，还要用全量清单判断依赖是否已有变动。读取错误原先返回空摘要，被当作清单不同。现在读取错误单独返回，开始安装和手动降级前也要先拿到摘要。已有安装状态暂时读不到清单时，下一轮继续判断；历史状态本来就没有安装前摘要时仍按原规则处理。

运行 `go test ./internal/systemupdate/updater -run 'TestUnreadablePackageList|TestAFailedPackageQuery|TestBootOffers'`，分别覆盖全量查询失败及恢复、单包查询失败和未改动包的正常恢复。

## 关联

- [系统更新规格](../specs/system-update.md)
- [更新服务](../../internal/systemupdate/updater/service.go)与[恢复测试](../../internal/systemupdate/updater/service_test.go)

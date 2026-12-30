# AI Worker 恢复测试偶尔多算一个描述符

状态：resolved（在 WSL 注入关闭延迟验证）
更新时间：2026-12-16

## 现象与复现

[项目检查](https://github.com/zhongwater123/A-NAS/actions/runs/49767064342/job/153316151490)中，恢复测试末尾的文件描述符数为 9，起初为 8。原样单跑通过。

在 `9f8431eb0` 的 `ai/` 下运行 `python3 -m unittest tests.test_worker_recovery.WorkerRecoveryTest.test_each_failure_is_followed_by_ordinary_work`。只在测试进程中包装 `protocol.write_response`，在第八次成功写出带 `reading` 的响应后延迟 250 毫秒再返回。记录该连接在 `/proc/self/fd` 的链接目标，并在两次计数时查看套接字。WSL 上从 6 增至 7，多出的正是仍未关闭的那条连接。

## 原因与验证

测试客户端和服务线程在同一进程。客户端读完指定长度的正文时，服务线程可能还没离开 `with conn`。收完正文不能保证已释放连接。每条连接只处理一个请求，测试客户端在原有超时内等到 EOF 再返回，若有多余数据则报错。保留原有描述符数量相等的断言。用相同的延迟复查两次计数，并运行 `python3 -m unittest tests.test_worker tests.test_worker_startup tests.test_worker_recovery`。

## 关联

- [测试客户端](../../ai/tests/test_worker.py)、[恢复用例](../../ai/tests/test_worker_recovery.py)、[Worker 连接生命周期](../../ai/anas_ai/worker.py)

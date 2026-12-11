# 墨水屏设备接口的共用样例

屏的固件在 [`firmware/eink-screen/`](../../../../firmware/eink-screen/README.md)，与设备接口之间没有生成的类型。两边的测试都读这里的文件（[跨进程契约](../../../../docs/development/testing.md#跨进程契约)）：改任何一边的格式，先改这里的样例，两边的测试都要跟着通过。

| 文件 | 是什么 | NAS 的测试 | 固件的测试 |
|---|---|---|---|
| `next-query.txt` | 固件 0.2.5 来问 `next` 时带的查询串：短按叫醒、贴过底条，带齐各项上报 | `internal/familyapi` 的 `TestDeviceSamples` 读出画面编号、`dirty`、`force` 与上报 | 用同样的上报拼查询串，逐字节相同 |
| `next-full.json`、`next-none.json` | NAS 的两种回答，各一行 | 按 NAS 写回答的方式重写，逐字节相同；`internal/httpapi` 的契约测试中真实回答的字段与它相同 | 读出 `action`、`bin`、`bar`、`server_time`、`next_at` |
| `screen-pattern.bin` | 整屏 48000 字节：800×480，每行 100 字节，每字节高位在左，1 是白。只有 (0,0)、(9,0)、(0,1)、(799,479) 四点黑 | `internal/eink` 的 `TestPictureSamples` 用 `Pack` 打出同一张图，逐字节相同 | 按自己的寻址找到这四个黑点 |
| `bar-pattern.bin` | 底条 5920 字节：592×80，每行 74 字节。只有 (0,0)、(8,1)、(591,79) 三点黑 | 同上 | 贴进整屏后落在 (0,400)、(8,401)、(591,479) |

两张图由 `EINK_WRITE_SAMPLES=1 go test ./internal/eink -run TestPictureSamples` 重新写出。固件那边的测试是 `firmware/eink-screen/tests/native/contract_test.c`，由 `make firmware-test`（`make check` 的一步，CI 也跑）编译运行。

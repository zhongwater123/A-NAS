# 时钟芯片库的来源

`upstream/` 下的 16 个文件从微雪官方仓库原样复制，一个字节都没改。2026-11-19 引入，用户已同意。

- 仓库：https://github.com/waveshareteam/ESP32-S3-ePaper-3.97
- 提交：`9b12d40731a80213b927ee8a421cae4082952819`（2026-03-20，和屏幕驱动同一个提交）
- 路径：`Arduino/libraries/SensorLib/`，`upstream/` 下的目录结构和它一样（`LICENSE` 在根上，其余在 `src/` 下）
- 库：SensorLib，作者 Lewis He，版本 **0.3.1**（`library.json` 和 `src/SensorLib_Version.h` 里的三个版本号；同一文件里的版本字符串 `SENSORLIB_VERSION_STR` 写的是 "v0.3.0"，是上游没改，以数字为准）
- 只取了 `SensorPCF85063` 用到的文件：从 `SensorPCF85063.hpp` 开始顺着 `#include` 找全。整个库还有触摸、姿态、Bosch 传感器等一大堆，用不上，没拿。
- 下载：用 `gh api repos/waveshareteam/ESP32-S3-ePaper-3.97/git/blobs/<sha>` 按提交里的文件逐个取。取完用 `git hash-object` 核对，每个文件都和提交里的 blob 一致。

**许可**：MIT。原文是 `upstream/LICENSE`（Copyright (c) 2022 lewis he），复制自仓库的 `Arduino/libraries/SensorLib/LICENSE`；各文件头里也有同样的 MIT 声明。

| 文件（`upstream/` 下） | 字节 | SHA-256 |
|---|---|---|
| `LICENSE` | 1065 | `08c3c586bb218337a79867e6fed917c65ee041858e93cb856c4d610e3d0dc413` |
| `src/DevicesPins.h` | 3814 | `5370d3510db11823f40a63f6ebc28f85780f611e6159300be19fed79fbb78245` |
| `src/REG/PCF85063Constants.h` | 2988 | `e121b25a414768b20cdc82258c60a9b09bc4b578e55bf650b9106e8ebf95a2ca` |
| `src/SensorLib.h` | 5849 | `4ef98ec46cc5d6beb67d09f2df87a3266ae5cb58d111b7f5956b8137f0c0e50f` |
| `src/SensorLib_Version.h` | 2146 | `1172b8b74130f18ff700acf8e7c56c69f436ad9a04f368da0eb0e79c775ce44e` |
| `src/SensorPCF85063.hpp` | 11144 | `f8ee7e76a41c03fd95637cdb8da6870b660ea56060f43b08af8637169c87e749` |
| `src/SensorPlatform.hpp` | 3725 | `830f73cd67769cceab0c5c317afab5f70efe8d45e2751b71f872830415553e0e` |
| `src/SensorRTC.h` | 25532 | `88739cd0dcf7f89d357da9912dcf1a0c71257dc3b45227e28ed68369346bb860` |
| `src/platform/SensorCommBase.hpp` | 5064 | `a628667b87fb2b7f77263c370a22ae8ab058bdb94dfe79cb8b42f061065e13bc` |
| `src/platform/SensorCommCustom.hpp` | 4536 | `d217d42b6a1f81361f435e80a931cc05f88b8f2e5b3087145cf9aa326439b06c` |
| `src/platform/SensorCommCustomHal.hpp` | 3079 | `7327044896821074e51ab81591c2f42211334648f3f14e4f4fef713cc30c34ae` |
| `src/platform/SensorCommDebug.hpp` | 3218 | `840b77e359511e4cd4ae5535e6fb4fa8e7a6915703805918172b38dc82340aa9` |
| `src/platform/SensorCommStatic.hpp` | 1812 | `838c975c8728de1bfad93dd8ac42e9415ed09bd9aecd90f123a9a999a769b757` |
| `src/platform/espidf/SensorCommEspIDF_HW.hpp` | 3067 | `382708e80f7ff2b3ff39036a00f654ee809e408d89b0a472895da791ce4b418d` |
| `src/platform/espidf/SensorCommEspIDF_I2C.hpp` | 9192 | `7def4582dedcd11c7083546046f6ffda30cbdd65a46100b5dc8a8999d9d50adc` |
| `src/platform/espidf/SensorCommEspIDF_SPI.hpp` | 7826 | `03d70f62a4272d21eca464c781f571b0c0e60d97b7e2d60e571b8ad6723d96e2` |

全是头文件，库这部分没有要编译的 .cpp（`SensorCommDebug.cpp`、`SensorCommStatic.cpp` 只给别的传感器用，没拿）。`SensorPlatform.hpp` 会把 ESP-IDF 下的 I2C、SPI、GPIO 接入头文件都包含进来，所以 `espidf/` 三个文件都要有，虽然我们只用自定义回调。

**我们自己写的**（不是复制来的）：
- `CMakeLists.txt`：只编 `pcf_c.cpp`；定义 `CONFIG_SENSORLIB_ESP_IDF_NEW_API`。这个宏本该由 SensorLib 自带的 Kconfig 给（默认就是它），我们没带那个 Kconfig；不定义的话库会去包含旧版 I2C 驱动，和新版同时链进来开机会报冲突。
- `pcf.h`、`pcf_c.cpp`：给 C 代码用的薄接口。I2C 读写走库支持的自定义回调（`begin(CustomCallback)`），由我们做，每次最多等 100ms（库自己接 ESP-IDF 驱动时超时是 -1）。I2C 总线和电源芯片共用，由 `components/axp` 的 `axp_i2c_bus` 建。
  - 不叫 `rtc.h`、函数不用 `rtc_` 开头：ESP-IDF 自己有 `rtc.h` 和 `rtc_init`，编译时撞了名。
  - 补了上游一个漏洞：`SensorPCF85063::setAlarm` 只写了秒、分、时、日四个闹钟寄存器，漏了"星期"（0x0F）。星期闹钟如果被别的程序打开过，闹钟只会在那个星期几响。`pcf_c.cpp` 设闹钟时补写 0x0F = 0x80（不按星期比）。没改上游文件。
- 官方 IDF08 的 `pcf85063_bsp.c` 没有许可证头，没复制，也没参考它的代码。

**换上游版本时**：用新文件覆盖 `upstream/`，顺着 `SensorPCF85063.hpp` 的 `#include` 重新核对要哪些文件，更新上面的提交号和 SHA-256；看新版 `setAlarm` 是否已经写满 5 个寄存器，写满了就把 `pcf_c.cpp` 里补写那一行去掉。

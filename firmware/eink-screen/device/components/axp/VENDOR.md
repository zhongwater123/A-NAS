# 电源芯片库的来源

`upstream/` 下的 23 个文件从微雪官方仓库原样复制，一个字节都没改。2026-11-19 引入，用户已同意。

- 仓库：https://github.com/waveshareteam/ESP32-S3-ePaper-3.97
- 提交：`9b12d40731a80213b927ee8a421cae4082952819`（2026-03-20，和屏幕驱动同一个提交）
- 路径：`ESP-IDF/08_ESP32-S3_e-Paper-3.97/components/axpPower/`，`upstream/` 下的目录结构和它一样
- 库：XPowersLib，作者 Lewis He，版本 **0.2.7**（`src/XPowersLib_Version.h`）。官方示例里带的是它的一份副本。
- 下载：用 `gh api repos/waveshareteam/ESP32-S3-ePaper-3.97/git/blobs/<sha>` 按提交里的文件逐个取。取完用 `git hash-object` 核对，每个文件都和提交里的 blob 一致。

**许可**：XPowersLib 是 MIT 许可。原文在各文件头里，例如 `src/XPowersLib.h` 第 1–23 行（"Permission is hereby granted, free of charge … The above copyright notice and this permission notice shall be included in all copies"，Copyright (c) 2022/2024 lewis he）。`axpPower/` 里没有单独的 LICENSE 文件。
- `src/REG/AXP192Constants.h`、`AXP202Constants.h`、`AXP2101Constants.h`、`AXP216Constants.h` 四个文件没有文件头，只有寄存器地址的宏。它们是 XPowersLib 的一部分，按整个库的 MIT 许可看待。
- 上游同目录的 `axp_prot.cpp`、`axp_prot.h`、`CMakeLists.txt` 是微雪自己写的示例代码，**没有许可证头**（上游仓库根目录也没有 LICENSE），所以没有复制进来，只借了其中的参数（充电电流、关机电压等）。

| 文件（`upstream/` 下） | 字节 | SHA-256 | 编译 |
|---|---|---|---|
| `src/PowerDeliveryHUSB238.hpp` | 4060 | `fe5b8f128960db5912008f19972213ab4b8718a9d7513b48d8a8856a9a64e592` | 头文件 |
| `src/PowersBQ25896.tpp` | 43747 | `04ea9c5e6e510470fcb74ae258e0346cf0bc369aaf4a07aaf393e71e0479c51d` | 头文件（没用到） |
| `src/PowersSY6970.tpp` | 26979 | `dedfc8e473d1af374a3a297dc61d71eb951c5d228907f7542b5e4f7ad560a43e` | 头文件（没用到） |
| `src/REG/AXP192Constants.h` | 9291 | `d6f3704c3263290689b4a70832c5f425965bfc4bec15d7ed7d82aecf3f07f9c1` | 头文件（没用到） |
| `src/REG/AXP202Constants.h` | 9635 | `72f61be354bcc68728c928b841313f5af1a8f514befdab7bd370a8e2604ddb17` | 头文件（没用到） |
| `src/REG/AXP2101Constants.h` | 10604 | `ee5ae2828fdf6583600e228f4be927ddd20e0299e6c71dc292469d16f27b366e` | 头文件 |
| `src/REG/AXP216Constants.h` | 5128 | `1d7cf5075073848919956a77c0f00bcdcb16641b626f959be3b6bc967c85925e` | 头文件（没用到） |
| `src/REG/BQ25896Constants.h` | 5564 | `7c955e51e4af24b1d7544a4434eafdce83c74f9cca890c4c874cf27a4e40b739` | 头文件（没用到） |
| `src/REG/GeneralPPMConstants.h` | 3001 | `d833bdcacf4ebb8f64a44bebdc4fb90277158132e18f4b87524e957f4db42d65` | 头文件（没用到） |
| `src/REG/HUSB238Constants.h` | 2051 | `3378ac1065f0c0d5e0065b9f5fccc41b5d31e0eb93666e85e2d8150188f29284` | 头文件 |
| `src/REG/SY6970Constants.h` | 4499 | `f95f97e416c00748af9f3ace565cb4a02ac74c96d3f8d61ac8a2431b7f493883` | 头文件（没用到） |
| `src/XPowersAXP192.tpp` | 61338 | `f36cfb09022e5c4c955e7b003a39fa10606eb3f7d2118679247557a227ebfd4d` | 头文件（没用到） |
| `src/XPowersAXP202.tpp` | 47305 | `0aa86518b1c954ff89c8b009df25cb0ed5da163bef08896d733e9ba94acad6eb` | 头文件（没用到） |
| `src/XPowersAXP2101.tpp` | 94954 | `88a02cdb1dd91e1ba316c3f43f8ef178e63096ac9814d427abb94544f73e01f8` | 头文件 |
| `src/XPowersCommon.tpp` | 15316 | `2313f7cefd7bed5aabf149db8958da252a8f297b45e6d5837eb7c4513e668332` | 头文件 |
| `src/XPowersLib.h` | 1951 | `5e7602558bd159a7886eb5196d75224e3d2887040e12c74368d7b22ad82cebe1` | 头文件 |
| `src/XPowersLibInterface.cpp` | 6612 | `87af4ae5ec20d8196f25bb85f35ba4364c740bf92d4367362969c9274415f43f` | 是 |
| `src/XPowersLibInterface.hpp` | 20460 | `b54c0ea616ac8990ff1132daf8ab1e1699fce89e5846f68b21329f80b5f24eab` | 头文件 |
| `src/XPowersLib_Version.h` | 2120 | `c078bbe09df3fc6a35b3ff8c8adbe4444f82a44088065e8aceaf36299bbc4755` | 头文件 |
| `src/XPowersParams.hpp` | 18238 | `3895e3f87ce59242a1d4883a0bd9cc25ba9d1ad4c241aabfac8a2721bb9701a4` | 头文件 |

"头文件（没用到）"：别的芯片的代码，我们只定义了 `XPOWERS_CHIP_AXP2101`，编译时不会包含它们。按"整个组件原样搬"留着，不删。

**我们自己写的**（不是复制来的）：
- `CMakeLists.txt`（组件根目录这个）：只编 `axp_c.cpp` 和 `upstream/src/XPowersLibInterface.cpp`；定义 `XPOWERS_CHIP_AXP2101`（只要 AXP2101 那一套）和 `CONFIG_XPOWERS_ESP_IDF_NEW_API`（让库包含新版 I2C 驱动的头文件，新旧两套 I2C 驱动同时链进来开机会报冲突）。官方 CMakeLists 也是这两个定义。
- `axp.h`、`axp_c.cpp`：给 C 代码用的薄接口。I2C 读写走库支持的自定义回调，由我们做，每次最多等 100ms（库自己接 ESP-IDF 驱动时超时是 -1，总线卡住会一直等）。设置值照官方示例 `axp_prot.cpp` 的 `axp_init`（没复制进来），和官方不同的三处见 `axp.h` 里 `axp_setup` 的注释。
- 板上 I2C 总线（SDA 41、SCL 42）也在这里建（`axp_i2c_bus`），时钟芯片组件 `components/rtc` 借用。

**谁替了谁**：原来的 `components/pmu`（手写寄存器、只管 ALDO3）已删掉，它的两件事改由这里做：读芯片型号 → `axp_init`；开关 ALDO3 → `axp_epd_power`。现在只有这一个组件碰电源芯片。

**换上游版本时**：用新文件覆盖 `upstream/`，更新上面的提交号和 SHA-256，编译一次，再在真机上看开机日志里"电源芯片已连上""电池：…"两行。

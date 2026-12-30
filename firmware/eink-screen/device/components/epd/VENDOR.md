# 屏幕驱动的来源

`upstream/` 下的两个文件原样复制自微雪官方仓库，一个字节都没改。2026-11-18 用户同意引入。

| 文件 | 来源 | SHA-256 |
|---|---|---|
| `upstream/EPD_3in97.cpp` | https://github.com/waveshareteam/ESP32-S3-ePaper-3.97 提交 `9b12d40731a80213b927ee8a421cae4082952819`（2026-03-20），`Arduino/examples/02_E-Paper_Example/EPD_3in97.cpp` | `c24bba4dcd64e1a91e91fc8bbde52929b93e3132a17effc60576fb6866631de6` |
| `upstream/EPD_3in97.h` | 同上，`EPD_3in97.h` | `0a691d311a81298c18ddc215fc90ad61a6d0d28a923c3a89d4868229067c1ee0` |

**许可**：文件头写的是 MIT 式许可（"Permission is hereby granted, free of charge … The above copyright notice and this permission notice shall be included in all copies"）。仓库根目录没有单独的 LICENSE 文件，以文件头为准，版权声明原样保留。

**我们自己写的**（不是复制来的）：
- `DEV_Config.h`、`DEV_Config.c`：在 ESP-IDF 上实现驱动要的底层接口，即 GPIO、SPI 和延时。示例原来的实现用的是 Arduino 的 `digitalWrite`、`SPI`，这里换成了 ESP-IDF 的写法。
- `Debug.h`：示例原来的版本依赖 Arduino 的 `Serial`，这里改用 ESP-IDF 的日志。
- `EPD_3in97_c.c`：开头一行 `#include "upstream/EPD_3in97.cpp"`。官方文件的扩展名是 .cpp，内容其实是普通 C；按 C++ 编译时函数名会被改写，C 代码就链接不上，所以借这个文件把它当 C 编译。
- `EPD_3in97_c.c` 后半段和 `EPD_3in97_extra.h`（阶段 4 局刷加的）：`EPD_3IN97_Load_Base`，把一整屏图写进屏的两块显存（0x24、0x26）、不刷新，局刷前用。命令和顺序照官方 `EPD_3IN97_Display_Base` 的前半段，只是片选拉低一次整块发送。和官方文件编在同一个源文件里，才用得上它的 `static` 发命令函数；官方文件本身没改。局刷本身用的是官方的 `EPD_3IN97_Display_Partial`，波形没动。官方头文件里声明了 `EPD_3IN97_Init_Partial`，但 .cpp 里没有实现，不能调用（`Display_Partial` 自己会复位、设窗口，用不着它）。

引脚和 SPI 参数（SPI3_HOST、20MHz、模式 0）照的是官方 IDF08 `components/epaper_port/epaper_port.c`。那个文件没有许可证头，所以只借了参数，没有复制代码。

**换上游版本时**：用新文件覆盖 `upstream/`，更新上面的提交号和 SHA-256，再跑阶段 1 的测试图验收。

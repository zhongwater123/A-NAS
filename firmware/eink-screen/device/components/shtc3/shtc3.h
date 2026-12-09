/* 板上温湿度传感器 SHTC3（I2C 0x70，和电源芯片、时钟芯片同一条总线，总线由 components/axp 建）。
 * 我们自己写的，只按 Sensirion SHTC3 数据手册的命令和时序（没有复制官方或第三方代码）：
 *   唤醒 0x3517（之后至少等 240µs）→ 量一次：普通模式、先温度、不拉住时钟 0x7866 → 等 15ms（手册最长 12.1ms）
 *   → 读 6 字节 → 睡 0xB098。
 * 只回原始 6 字节；校验和换算在 main/wake_logic.c 的 wl_shtc3_parse（纯 C，电脑上能测）。
 * 每次 I2C 最多等 100ms（和电源芯片、时钟芯片一样，总线卡住不会一直等）。 */
#pragma once
#include <stdint.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* 读一次：成功返回 ESP_OK，out 是温度高、温度低、CRC、湿度高、湿度低、CRC。读完让传感器回去睡（约 0.3µA）。 */
esp_err_t shtc3_read_raw(uint8_t out[6]);

#ifdef __cplusplus
}
#endif

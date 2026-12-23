/* 电源芯片（TG28，按 AXP2101 认）的 C 接口，底下用的是 XPowersLib（upstream/，MIT，来源见 VENDOR.md）。
 * 这块板上电源芯片和时钟芯片挂在同一条 I2C 总线上（SDA 41、SCL 42），总线也由这里建，时钟芯片组件（components/rtc）借用。
 *
 * 开机顺序：axp_init → axp_setup → 需要时 axp_key_irq、axp_battery；刷屏前后 axp_epd_power；最后 axp_power_off。
 * 出错时返回 ESP_FAIL（I2C 读写失败）或 ESP_ERR_NOT_FOUND（芯片型号不对）。 */
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "driver/i2c_master.h"
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* 板上的 I2C 总线（I2C_NUM_0，100kHz）。第一次调用时建，以后都返回同一个。 */
esp_err_t axp_i2c_bus(i2c_master_bus_handle_t *out);

/* 连上电源芯片，核对芯片型号是 0x4A（阶段 0 实测 TG28 读出来就是 0x4A）。重复调用没关系。 */
esp_err_t axp_init(void);

/* 每次开机都设一遍（关机后设置是否保留没实测过）。照官方 IDF08 axp_prot.cpp 的参数：
 *   充电截止 4.2V、充电电流 200mA、预充 50mA、截止电流 25mA；USB 输入限 4.36V / 1500mA；系统 2.6V 以下关机；
 *   电量低于 10% 报警、低于 5% 关机；开电量计学习；打开电池、USB、系统电压的测量；关充电灯。
 * 和官方不同的四处：
 *   1. 关掉 RTC 备用电池充电（座子永远空着）；
 *   2. PWR 键开机从按 1 秒改成 128 毫秒，轻点就开机（0.2.14 起）；
 *   3. 按键关机时间从 4 秒改成 10 秒，芯片的最长一档（0.2.15 起；给"按住贴底条"留时间）；
 *   4. ALDO3 不在这里开，由 axp_epd_power 显式开关。
 * 另外只打开 PWR 键短按、长按两个中断，供 axp_key_irq 读。DC1、ALDO1、ALDO2 不碰。 */
esp_err_t axp_setup(void);

/* 屏幕供电 ALDO3：打开时先设 3.3V 再开，开完等 10ms 再去复位屏幕（官方 EPD_Power_ON 的做法）。 */
esp_err_t axp_epd_power(bool on);

typedef struct {
    int percent;     /* 电量百分比；没接电池是 -1 */
    int mv;          /* 电池电压（毫伏）；没接电池是 0 */
    bool usb;        /* 插着 USB（有可用的 VBUS） */
    bool charging;   /* 正在充电 */
} axp_battery_t;

esp_err_t axp_battery(axp_battery_t *out);

/* 读出 PWR 键的短按、长按中断，然后把电源芯片的中断标志全部清掉。要先调过 axp_setup（它打开这两个中断）。 */
esp_err_t axp_key_irq(bool *short_press, bool *long_press);

/* 电源芯片记下的这次开机原因（寄存器 0x20，原样给出）：bit0 = PWRON 线被拉低（PWR 键或时钟闹钟），
 * bit2 = 插上 USB，bit4 = 插上电池。XPowersLib 的 getPowerOnSource 只是把这个寄存器原样返回。
 * 在 TG28 上每一位是不是都照 AXP2101 手册，要真机核对。读失败时 *raw 为 0。
 * 它只在电源芯片自己开机时更新：ESP 自己重启（看门狗、崩溃、欠压、USB 复位）后还是旧值，所以只在上电复位时用。 */
esp_err_t axp_pwron_status(uint8_t *raw);

/* 整机关电：除了时钟芯片那一路（VRTC），全部断电。正常情况下不会返回。 */
void axp_power_off(void);

#ifdef __cplusplus
}
#endif

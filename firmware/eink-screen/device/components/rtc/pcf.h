/* 时钟芯片 PCF85063ATL 的 C 接口（不叫 rtc.h、函数不用 rtc_ 开头：ESP-IDF 自己有 rtc.h 和 rtc_init，会撞名），底下用的是 SensorLib 0.3.1 的 SensorPCF85063（upstream/，MIT，来源见 VENDOR.md）。
 * 和电源芯片共用一条 I2C 总线（总线由 components/axp 建，见 axp_i2c_bus）。
 *
 * 闹钟怎么叫醒整机：闹钟到点，芯片置闹钟标志并拉低 INT；INT 和 PWR 键接在同一条线上，电源芯片当作按了键，开机。
 * 标志不清，线就一直被拉着，所以醒来后要尽早：先 pcf_alarm_fired 读出来，再 pcf_disable_alarm 关掉闹钟并清标志。
 * pcf_init 不碰闹钟标志，可以放心先调。pcf_init 失败过的话，后面每个函数会先再连一次，连不上就返回 ESP_FAIL。
 *
 * 时间一律是本地时间（服务端的 server_time / next_at 是什么时区就写什么时区），struct tm 的约定照 C 标准：
 * tm_year 从 1900 年算，tm_mon 是 0–11。芯片只存 2000–2099 年。出错时返回 ESP_FAIL（I2C 读写失败）。 */
#pragma once
#include <stdbool.h>
#include <time.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* 连上时钟芯片，确认它在走、是 24 小时制。重复调用没关系。没连上时其他函数一律返回 ESP_FAIL（先自动重连一次）。 */
esp_err_t pcf_init(void);

esp_err_t pcf_get_time(struct tm *out);
esp_err_t pcf_set_time(const struct tm *t);   /* 星期由芯片库按日期算，t->tm_wday 不用填 */

/* 设闹钟并打开（同时清掉旧的闹钟标志，免得一打开就拉线）。
 * _hm：每天到这个时分响；_at：日、时、分、秒都对上才响，用来写服务端给的 next_at。
 * 设的时间要在当前时间之后，否则要等到下个月同一天同一时刻才响。 */
esp_err_t pcf_set_alarm_hm(int hour, int minute);
esp_err_t pcf_set_alarm_at(const struct tm *t);

esp_err_t pcf_alarm_fired(bool *fired);   /* 读闹钟标志：这次是不是闹钟叫醒的 */
esp_err_t pcf_clear_alarm(void);          /* 清闹钟标志，松开 INT 线；闹钟本身还开着 */
esp_err_t pcf_disable_alarm(void);        /* 关闹钟（不会再响），并清标志 */

#ifdef __cplusplus
}
#endif

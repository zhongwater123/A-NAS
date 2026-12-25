/* pcf.h 的实现：把 SensorLib 的 SensorPCF85063 包成几个 C 函数。
 * SensorLib 也能直接接 ESP-IDF 的 I2C 驱动，但它那条路的超时是 -1（总线卡住就一直等），
 * 所以这里用它支持的"自定义回调"，I2C 读写由我们来做，每次最多等 100ms。
 * 库的大多数函数不报 I2C 错误，所以回调里失败时记一个标志，每个 C 函数开头清零、结尾看它。
 * 库的"读-改-写"读失败时会拿 0xFF 改出来的值照样写回，所以同一次调用里读失败过，后面的写一律不发。
 * 库里的 24 小时制标志只在连上以后才设，没连上时按 12 小时制读写会错，所以没连上就先重连，连不上就报错。 */
#include "pcf.h"

#include <string.h>

#include "SensorPCF85063.hpp"
#include "axp.h"
#include "esp_log.h"

#define RTC_ADDR 0x51
#define I2C_MS 100
#define NO_ALARM 0xFF            /* 库里的 PCF85063_NO_ALARM（protected，外面拿不到） */
#define REG_ALARM_WEEKDAY 0x0F   /* 数据手册：星期闹钟寄存器，最高位 1 = 不按星期比 */

static const char *TAG = "rtc";
static i2c_master_dev_handle_t s_dev;
static SensorPCF85063 s_rtc;
static bool s_fail;              /* 这次调用里有没有 I2C 读写失败 */
static bool s_ready;             /* pcf_init 成功过 */

/* SensorLib 的自定义回调：writeReg 表示先发寄存器地址，isWrite 表示写（否则读） */
static bool xfer(uint8_t addr, uint8_t reg, uint8_t *buf, size_t len, bool writeReg, bool isWrite)
{
    if (isWrite && s_fail) return false;   /* 这次调用里已经读失败过，库会拿 0xFF 改出来的值写回，不能写 */
    esp_err_t e = ESP_FAIL;
    if (s_dev) {
        if (isWrite) {
            uint8_t tmp[17];
            size_t n = 0;
            if (writeReg) tmp[n++] = reg;
            if (n + len <= sizeof(tmp)) {
                memcpy(tmp + n, buf, len);
                e = i2c_master_transmit(s_dev, tmp, n + len, I2C_MS);
            }
        } else if (writeReg) {
            e = i2c_master_transmit_receive(s_dev, &reg, 1, buf, len, I2C_MS);
        } else {
            e = i2c_master_receive(s_dev, buf, len, I2C_MS);
        }
    }
    if (e != ESP_OK) s_fail = true;
    return e == ESP_OK;
}

static esp_err_t result(const char *what)
{
    if (s_fail) {
        ESP_LOGW(TAG, "%s：I2C 读写失败", what);
        return ESP_FAIL;
    }
    return ESP_OK;
}

esp_err_t pcf_init(void)
{
    if (!s_dev) {
        i2c_master_bus_handle_t bus;
        esp_err_t e = axp_i2c_bus(&bus);
        if (e != ESP_OK) return e;
        i2c_device_config_t dev = {};
        dev.dev_addr_length = I2C_ADDR_BIT_LEN_7;
        dev.device_address = RTC_ADDR;
        dev.scl_speed_hz = 100000;
        e = i2c_master_bus_add_device(bus, &dev, &s_dev);
        if (e != ESP_OK) {
            ESP_LOGE(TAG, "加时钟芯片失败：%s", esp_err_to_name(e));
            return e;
        }
    }
    s_ready = false;
    s_fail = false;
    bool ok = s_rtc.begin(xfer);   /* 试写 RAM 寄存器认芯片，设 24 小时制，让它走起来 */
    if (s_fail) return result("连时钟芯片");
    if (!ok) {
        ESP_LOGE(TAG, "时钟芯片没认出来，或者没在走");
        return ESP_ERR_NOT_FOUND;
    }
    s_ready = true;
    return ESP_OK;
}

/* 没连上过就再连一次；连不上，调用方直接报错 */
static bool ready(void)
{
    return s_ready || pcf_init() == ESP_OK;
}

esp_err_t pcf_get_time(struct tm *out)
{
    if (!ready()) return ESP_FAIL;
    s_fail = false;
    RTC_DateTime d = s_rtc.getDateTime();
    memset(out, 0, sizeof(*out));
    out->tm_year = d.getYear() - 1900;
    out->tm_mon = d.getMonth() - 1;
    out->tm_mday = d.getDay();
    out->tm_hour = d.getHour();
    out->tm_min = d.getMinute();
    out->tm_sec = d.getSecond();
    out->tm_wday = d.getWeek();
    out->tm_isdst = -1;
    return result("读时间");
}

esp_err_t pcf_set_time(const struct tm *t)
{
    if (!ready()) return ESP_FAIL;
    s_fail = false;
    s_rtc.setDateTime(RTC_DateTime(t->tm_year + 1900, t->tm_mon + 1, t->tm_mday, t->tm_hour, t->tm_min, t->tm_sec));
    return result("设时间");
}

/* SensorLib 0.3.1 的 setAlarm 只写了秒、分、时、日四个闹钟寄存器，漏了第五个"星期"。
 * 星期闹钟要是被别的程序（比如出厂固件）打开过，闹钟就只在那个星期几响，所以这里补写一次"不按星期比"。 */
static esp_err_t alarm_on(uint8_t hour, uint8_t minute, uint8_t second, uint8_t day, const char *what)
{
    if (!ready()) return ESP_FAIL;
    s_fail = false;
    s_rtc.setAlarm(hour, minute, second, day, NO_ALARM);
    uint8_t off = 0x80;
    xfer(RTC_ADDR, REG_ALARM_WEEKDAY, &off, 1, true, true);
    s_rtc.resetAlarm();    /* 先清旧标志再打开，免得一打开就拉线 */
    s_rtc.enableAlarm();
    return result(what);
}

esp_err_t pcf_set_alarm_hm(int hour, int minute)
{
    return alarm_on(hour, minute, NO_ALARM, NO_ALARM, "设闹钟（时分）");
}

esp_err_t pcf_set_alarm_at(const struct tm *t)
{
    return alarm_on(t->tm_hour, t->tm_min, t->tm_sec, t->tm_mday, "设闹钟（绝对时间）");
}

esp_err_t pcf_alarm_fired(bool *fired)
{
    *fired = false;
    if (!ready()) return ESP_FAIL;
    s_fail = false;
    *fired = s_rtc.isAlarmActive();
    if (s_fail) *fired = false;
    return result("读闹钟标志");
}

esp_err_t pcf_clear_alarm(void)
{
    if (!ready()) return ESP_FAIL;
    s_fail = false;
    s_rtc.resetAlarm();
    return result("清闹钟标志");
}

esp_err_t pcf_disable_alarm(void)
{
    if (!ready()) return ESP_FAIL;
    s_fail = false;
    s_rtc.disableAlarm();
    s_rtc.resetAlarm();
    return result("关闹钟");
}

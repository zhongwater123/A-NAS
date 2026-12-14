/* axp.h 的实现：把 XPowersLib 的 C++ 类包成几个 C 函数。
 * XPowersLib 自己也能直接用 ESP-IDF 的 I2C 驱动，但那条路的超时是 -1（总线卡住就一直等），
 * 所以这里用它支持的"自定义读写回调"，I2C 读写由我们来做，每次最多等 100ms。
 * 库的大多数函数不报 I2C 错误，所以回调里失败时记一个标志，每个 C 函数开头清零、结尾看它。 */
#include "axp.h"

#include <string.h>

#include "XPowersLib.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define BOARD_SDA 41        /* 官方 IDF08 i2c_bsp.h：SDA 41、SCL 42 */
#define BOARD_SCL 42
#define AXP_ADDR 0x34
#define I2C_MS 100
#define ALDO3_MV 3300       /* 官方 axp_init 设的是 3300mV */

static const char *TAG = "axp";
static i2c_master_bus_handle_t s_bus;
static i2c_master_dev_handle_t s_dev;
static XPowersPMU s_pmu;
static bool s_fail;         /* 这次调用里有没有 I2C 读写失败 */

static int rd(uint8_t addr, uint8_t reg, uint8_t *data, uint8_t len)
{
    if (s_dev && i2c_master_transmit_receive(s_dev, &reg, 1, data, len, I2C_MS) == ESP_OK) {
        return 0;
    }
    s_fail = true;
    return -1;
}

static int wr(uint8_t addr, uint8_t reg, uint8_t *data, uint8_t len)
{
    uint8_t buf[17];
    if (s_dev && len < sizeof(buf)) {
        buf[0] = reg;
        memcpy(buf + 1, data, len);
        if (i2c_master_transmit(s_dev, buf, len + 1, I2C_MS) == ESP_OK) {
            return 0;
        }
    }
    s_fail = true;
    return -1;
}

static esp_err_t result(const char *what)
{
    if (s_fail) {
        ESP_LOGW(TAG, "%s：I2C 读写失败", what);
        return ESP_FAIL;
    }
    return ESP_OK;
}

esp_err_t axp_i2c_bus(i2c_master_bus_handle_t *out)
{
    if (!s_bus) {
        i2c_master_bus_config_t bus = {};
        bus.i2c_port = I2C_NUM_0;
        bus.sda_io_num = (gpio_num_t)BOARD_SDA;
        bus.scl_io_num = (gpio_num_t)BOARD_SCL;
        bus.clk_source = I2C_CLK_SRC_DEFAULT;
        bus.glitch_ignore_cnt = 7;
        bus.flags.enable_internal_pullup = true;
        esp_err_t e = i2c_new_master_bus(&bus, &s_bus);
        if (e != ESP_OK) {
            ESP_LOGE(TAG, "建 I2C 总线失败：%s", esp_err_to_name(e));
            return e;
        }
    }
    *out = s_bus;
    return ESP_OK;
}

esp_err_t axp_init(void)
{
    if (!s_dev) {
        i2c_master_bus_handle_t bus;
        esp_err_t e = axp_i2c_bus(&bus);
        if (e != ESP_OK) return e;
        i2c_device_config_t dev = {};
        dev.dev_addr_length = I2C_ADDR_BIT_LEN_7;
        dev.device_address = AXP_ADDR;
        dev.scl_speed_hz = 100000;
        e = i2c_master_bus_add_device(bus, &dev, &s_dev);
        if (e != ESP_OK) {
            ESP_LOGE(TAG, "加电源芯片失败：%s", esp_err_to_name(e));
            return e;
        }
    }
    s_fail = false;
    bool ok = s_pmu.begin(AXP_ADDR, rd, wr);   /* 读芯片型号，要等于 0x4A */
    if (s_fail) return result("连电源芯片");
    if (!ok) {
        ESP_LOGE(TAG, "电源芯片型号不是 0x4A，XPowersLib 认不出来");
        return ESP_ERR_NOT_FOUND;
    }
    ESP_LOGI(TAG, "电源芯片已连上（按 AXP2101 认）");
    return ESP_OK;
}

esp_err_t axp_setup(void)
{
    s_fail = false;
    s_pmu.setVbusVoltageLimit(XPOWERS_AXP2101_VBUS_VOL_LIM_4V36);
    s_pmu.setVbusCurrentLimit(XPOWERS_AXP2101_VBUS_CUR_LIM_1500MA);
    s_pmu.setSysPowerDownVoltage(2600);

    s_pmu.setPowerKeyPressOnTime(XPOWERS_POWERON_128MS);  /* 轻点就开机（0.2.13 前是 1 秒，家里人按一下就松开机不了）；按住 2 秒收起由固件计时 */
    s_pmu.setPowerKeyPressOffTime(XPOWERS_POWEROFF_10S);  /* 官方 4 秒、0.2.14 及以前 6 秒；按住收起时贴底条要按下后约 8 秒才刷完，
                                                          * 6 秒会在刷到一半时被切电。10 秒是芯片的最长一档（0.2.15） */

    s_pmu.enableTemperatureMeasure();
    s_pmu.enableBattDetection();
    s_pmu.enableVbusVoltageMeasure();
    s_pmu.enableBattVoltageMeasure();
    s_pmu.enableSystemVoltageMeasure();

    s_pmu.setChargingLedMode(XPOWERS_CHG_LED_OFF);
    s_pmu.setPrechargeCurr(XPOWERS_AXP2101_PRECHARGE_50MA);
    s_pmu.setChargerConstantCurr(XPOWERS_AXP2101_CHG_CUR_200MA);
    s_pmu.setChargerTerminationCurr(XPOWERS_AXP2101_CHG_ITERM_25MA);
    s_pmu.setChargeTargetVoltage(XPOWERS_AXP2101_CHG_VOL_4V2);

    s_pmu.disableButtonBatteryCharge();                    /* 官方是打开，给 RTC 座充 3.0V */

    s_pmu.setLowBatWarnThreshold(10);
    s_pmu.setLowBatShutdownThreshold(5);
    s_pmu.fuelGaugeControl(true, true);

    s_pmu.disableIRQ(XPOWERS_AXP2101_ALL_IRQ);
    s_pmu.enableIRQ(XPOWERS_AXP2101_PKEY_SHORT_IRQ | XPOWERS_AXP2101_PKEY_LONG_IRQ);
    return result("设置电源芯片");
}

esp_err_t axp_epd_power(bool on)
{
    s_fail = false;
    if (on) {
        s_pmu.setALDO3Voltage(ALDO3_MV);
        s_pmu.enableALDO3();
    } else {
        s_pmu.disableALDO3();
    }
    esp_err_t e = result(on ? "打开屏幕供电" : "关闭屏幕供电");
    if (e == ESP_OK) {
        ESP_LOGI(TAG, "屏幕供电 ALDO3 %s", on ? "打开" : "关闭");
        if (on) {
            vTaskDelay(pdMS_TO_TICKS(10));   /* 官方打开后等 10ms 再复位屏幕 */
        }
    }
    return e;
}

esp_err_t axp_battery(axp_battery_t *out)
{
    s_fail = false;
    out->percent = s_pmu.getBatteryPercent();
    out->mv = s_pmu.getBattVoltage();
    out->usb = s_pmu.isVbusIn();
    out->charging = s_pmu.isCharging();
    return result("读电量");
}

esp_err_t axp_key_irq(bool *short_press, bool *long_press)
{
    s_fail = false;
    s_pmu.getIrqStatus();
    *short_press = s_pmu.isPekeyShortPressIrq();
    *long_press = s_pmu.isPekeyLongPressIrq();
    s_pmu.clearIrqStatus();
    if (s_fail) {
        *short_press = *long_press = false;   /* 读失败时库里的状态是乱的，不当真 */
    }
    return result("读按键中断");
}

esp_err_t axp_pwron_status(uint8_t *raw)
{
    s_fail = false;
    int v = s_pmu.getPowerOnSource();
    *raw = s_fail || v < 0 ? 0 : (uint8_t)v;
    return result("读开机原因");
}

void axp_power_off(void)
{
    ESP_LOGI(TAG, "整机关电");
    s_pmu.shutdown();
}

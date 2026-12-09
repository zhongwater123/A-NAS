/* SHTC3 温湿度传感器：唤醒、量一次、读 6 字节、睡。命令和时序见 shtc3.h 开头。 */
#include "shtc3.h"

#include "axp.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define SHTC3_ADDR 0x70
#define I2C_MS 100

static const char *TAG = "shtc3";
static i2c_master_dev_handle_t s_dev;

static esp_err_t cmd(uint16_t c)
{
    uint8_t b[2] = {(uint8_t)(c >> 8), (uint8_t)c};
    return i2c_master_transmit(s_dev, b, sizeof(b), I2C_MS);
}

esp_err_t shtc3_read_raw(uint8_t out[6])
{
    if (!s_dev) {
        i2c_master_bus_handle_t bus;
        esp_err_t e = axp_i2c_bus(&bus);
        if (e != ESP_OK) return e;
        i2c_device_config_t dev = {
            .dev_addr_length = I2C_ADDR_BIT_LEN_7,
            .device_address = SHTC3_ADDR,
            .scl_speed_hz = 100000,
        };
        e = i2c_master_bus_add_device(bus, &dev, &s_dev);
        if (e != ESP_OK) {
            ESP_LOGW(TAG, "加温湿度传感器失败：%s", esp_err_to_name(e));
            s_dev = NULL;
            return e;
        }
    }
    esp_err_t e = cmd(0x3517);                 /* 唤醒 */
    if (e != ESP_OK) ESP_LOGW(TAG, "唤醒失败：%s", esp_err_to_name(e));
    else {
        vTaskDelay(pdMS_TO_TICKS(2));           /* 手册至少 240µs；按系统节拍取整，等 2ms 稳妥 */
        e = cmd(0x7866);                        /* 普通模式、先温度、不拉住时钟 */
    }
    if (e == ESP_OK) {
        vTaskDelay(pdMS_TO_TICKS(15));
        e = i2c_master_receive(s_dev, out, 6, I2C_MS);
    }
    if (e != ESP_OK) ESP_LOGW(TAG, "量一次失败：%s", esp_err_to_name(e));
    cmd(0xB098);                                /* 不管成没成都让它回去睡 */
    return e;
}

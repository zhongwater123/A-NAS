#include "DEV_Config.h"

#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_check.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static spi_device_handle_t s_spi;

void DEV_Module_Init(void)
{
    gpio_config_t out = {
        .pin_bit_mask = (1ULL << EPD_CS_PIN) | (1ULL << EPD_DC_PIN) | (1ULL << EPD_RST_PIN),
        .mode = GPIO_MODE_OUTPUT,
    };
    ESP_ERROR_CHECK(gpio_config(&out));
    gpio_config_t in = {.pin_bit_mask = 1ULL << EPD_BUSY_PIN, .mode = GPIO_MODE_INPUT};
    ESP_ERROR_CHECK(gpio_config(&in));
    gpio_set_level(EPD_CS_PIN, 1);

    spi_bus_config_t bus = {
        .mosi_io_num = EPD_MOSI_PIN,
        .miso_io_num = -1,
        .sclk_io_num = EPD_SCK_PIN,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
        .max_transfer_sz = 4096,
    };
    ESP_ERROR_CHECK(spi_bus_initialize(SPI3_HOST, &bus, SPI_DMA_CH_AUTO));
    spi_device_interface_config_t dev = {
        .clock_speed_hz = 20 * 1000 * 1000,
        .mode = 0,
        .spics_io_num = -1,   /* 片选由驱动自己拉（每发一个字节拉一次），和官方示例一样 */
        .queue_size = 1,
    };
    ESP_ERROR_CHECK(spi_bus_add_device(SPI3_HOST, &dev, &s_spi));
}

void DEV_Digital_Write(int pin, int value)
{
    gpio_set_level(pin, value ? 1 : 0);
}

int DEV_Digital_Read(int pin)
{
    return gpio_get_level(pin);
}

void DEV_Delay_ms(uint32_t ms)
{
    vTaskDelay(pdMS_TO_TICKS(ms ? ms : 1));
}

void DEV_SPI_WriteByte(UBYTE data)
{
    spi_transaction_t t = {.length = 8, .flags = SPI_TRANS_USE_TXDATA, .tx_data = {data}};
    ESP_ERROR_CHECK(spi_device_polling_transmit(s_spi, &t));
}

void DEV_SPI_Write_nByte(const UBYTE *data, UDOUBLE len)
{
    while (len) {
        size_t n = len > 4096 ? 4096 : len;
        spi_transaction_t t = {.length = n * 8, .tx_buffer = data};
        ESP_ERROR_CHECK(spi_device_polling_transmit(s_spi, &t));
        data += n;
        len -= n;
    }
}

uint32_t DEV_Millis(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

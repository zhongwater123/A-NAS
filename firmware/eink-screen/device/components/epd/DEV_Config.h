/* 微雪屏幕驱动（upstream/EPD_3in97.cpp）需要的底层接口，在 ESP-IDF 上的实现。
 * 引脚和 SPI 参数照微雪官方在这块板上跑通的设置：SPI3_HOST、20MHz、模式 0；
 * SCK 11、MOSI 12、CS 10、DC 9、RST 46、BUSY 3（官方 Arduino 示例 DEV_Config.h，以及 IDF08 epaper_port.c 的参数）。 */
#pragma once
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define UBYTE   uint8_t
#define UWORD   uint16_t
#define UDOUBLE uint32_t

#define EPD_SCK_PIN  11
#define EPD_MOSI_PIN 12
#define EPD_CS_PIN   10
#define EPD_RST_PIN  46
#define EPD_DC_PIN   9
#define EPD_BUSY_PIN 3

void DEV_Digital_Write(int pin, int value);
int DEV_Digital_Read(int pin);
void DEV_Delay_ms(uint32_t ms);
void DEV_SPI_WriteByte(UBYTE data);
void DEV_SPI_Write_nByte(const UBYTE *data, UDOUBLE len);

/* 我们自己加的：初始化引脚和 SPI；量 BUSY 用的毫秒计时 */
void DEV_Module_Init(void);
uint32_t DEV_Millis(void);

#ifdef __cplusplus
}
#endif

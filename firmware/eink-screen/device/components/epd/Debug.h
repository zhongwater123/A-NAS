/* 代替微雪示例里的 Debug.h（那个版本依赖 Arduino 的 Serial）。驱动里的调试输出走 ESP-IDF 日志的 DEBUG 级别。 */
#pragma once
#include "esp_log.h"
#define Debug(__info) ESP_LOGD("epd", "%s", __info)

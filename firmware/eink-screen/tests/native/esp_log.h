#pragma once
#define ESP_LOG_WARN 2
#define ESP_LOGI(...) ((void)0)
#define ESP_LOGW(...) ((void)0)
void esp_log_level_set(const char*,int);

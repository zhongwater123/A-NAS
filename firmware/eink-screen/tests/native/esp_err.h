#pragma once
#define ESP_OK 0
#define ESP_FAIL -1
typedef int esp_err_t;
#define ESP_ERR_TIMEOUT 0x107
#define ESP_ERROR_CHECK(x) do {if((x)!=ESP_OK)__builtin_trap();}while(0)

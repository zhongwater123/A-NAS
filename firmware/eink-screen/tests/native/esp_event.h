#pragma once
#include <stdint.h>
#include "esp_err.h"
typedef const void *esp_event_base_t;
#define WIFI_EVENT ((void*)1)
#define IP_EVENT ((void*)2)
#define ESP_EVENT_ANY_ID -1
#define WIFI_EVENT_STA_START 1
#define WIFI_EVENT_STA_DISCONNECTED 2
#define IP_EVENT_STA_GOT_IP 3
int esp_event_loop_create_default(void);
int esp_event_handler_register(esp_event_base_t,int32_t,void(*)(void*,esp_event_base_t,int32_t,void*),void*);

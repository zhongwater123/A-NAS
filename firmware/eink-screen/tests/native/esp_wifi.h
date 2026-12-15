#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#define WIFI_REASON_NO_AP_FOUND 201
#define WIFI_REASON_AUTH_FAIL 202
#define WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT 15
#define WIFI_REASON_HANDSHAKE_TIMEOUT 204
#define WIFI_STORAGE_RAM 1
#define WIFI_MODE_STA 1
#define WIFI_IF_STA 0
#define WIFI_INIT_CONFIG_DEFAULT() (wifi_init_config_t){0}
typedef struct {int reason;} wifi_event_sta_disconnected_t;
typedef struct {uint8_t bssid[6];uint8_t primary;int rssi;} wifi_ap_record_t;
typedef struct {int unused;} wifi_init_config_t;
typedef struct {struct {uint8_t ssid[32],password[64];bool bssid_set;uint8_t bssid[6];uint8_t channel;} sta;} wifi_config_t;
int esp_wifi_connect(void);int esp_wifi_disconnect(void);int esp_wifi_init(const wifi_init_config_t*);int esp_wifi_set_storage(int);
int esp_wifi_set_mode(int);int esp_wifi_set_config(int,const wifi_config_t*);int esp_wifi_start(void);int esp_wifi_stop(void);
int esp_wifi_sta_get_ap_info(wifi_ap_record_t*);

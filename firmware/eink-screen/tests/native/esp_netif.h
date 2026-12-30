#pragma once
#include <stdint.h>
typedef void esp_netif_t;
typedef struct {struct {uint32_t ip;} ip_info;} ip_event_got_ip_t;
#define IPSTR "%d"
#define IP2STR(p) 0
int esp_netif_init(void);esp_netif_t* esp_netif_create_default_wifi_sta(void);

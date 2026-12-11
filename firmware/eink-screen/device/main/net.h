/* 联网：连 Wi-Fi、带令牌发 GET。只用设备接口那三条路径（docs/specs/eink-screens.md 的设备接口）。 */
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"

/* 上次连上的路由器：信道 + 路由器地址（BSSID）。channel 为 0 表示不知道。 */
typedef struct {
    uint8_t channel;
    uint8_t bssid[6];
} net_ap_t;

/* 连 Wi-Fi，等拿到地址；超时返回 ESP_ERR_TIMEOUT，并在日志里写出可能的原因。rssi 填信号强度（dBm）。
 * hint 不为 NULL 且有信道时先只在那个信道找那台路由器（快连），3 秒没连上再改成全信道扫描。
 * 默认 DHCP；menuconfig 里打开"固定 IP"才用固定地址（要先在路由器上给它保留这个地址）。 */
esp_err_t net_wifi_connect(const char *ssid, const char *pass, const net_ap_t *hint, int timeout_ms, int *rssi);

/* 最近一次 net_wifi_connect 是不是按上次的信道和路由器直接连上的。快连没连上、改成全信道扫描后才连上的，是 false。 */
bool net_wifi_fast(void);

/* net_wifi_connect 超时以后，驱动还在后台一直重试；用这个接着等。 */
esp_err_t net_wifi_wait(int timeout_ms, int *rssi);

/* 现在连着的路由器的信道和地址，存起来下次快连 */
esp_err_t net_wifi_ap(net_ap_t *out);

/* 关掉 Wi-Fi（下载完、刷屏前），省电 */
void net_wifi_off(void);

/* GET url，请求头带 Authorization: Bearer <token>。正文读进 buf（最多 cap 字节），*len 是读到的字节数。
 * hash 不为 NULL 时，填响应头 X-Content-Hash（没有就是空串）。
 * timeout_ms 是整次请求的时间预算，最多 10 秒（超过按 10 秒算），醒来总时长快用完时调用方传小一点。
 * 返回 HTTP 状态码；传输、超时或消息完整性失败返回 -1，正文比 cap 长返回 -2。
 * 只有完整接收且未超过整次请求时间预算时才返回 200。 */
int net_get(const char *url, const char *token, uint8_t *buf, int cap, int *len, char *hash, int hash_cap,
            int timeout_ms);

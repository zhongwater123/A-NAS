#include "net.h"

#include <string.h>
#include <strings.h>

#include "esp_event.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"

static const char *TAG = "net";
#define GOT_IP BIT0
#define HINT_MS 3000   /* 按上次的信道和路由器快连，等这么久没连上就改成全信道扫描 */

static EventGroupHandle_t s_ev;
static int s_last_reason;
static volatile bool s_hold;   /* 正在改配置：断开事件里先别自动重连 */
static bool s_fast;            /* 这次是按上次的信道和路由器直接连上的（没改成全信道扫描），日志用 */

static void on_wifi(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        s_last_reason = ((wifi_event_sta_disconnected_t *)data)->reason;
        xEventGroupClearBits(s_ev, GOT_IP);
        if (!s_hold) esp_wifi_connect();   /* 一直重试，直到 net_wifi_connect 超时 */
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = data;
        ESP_LOGI(TAG, "拿到地址 " IPSTR, IP2STR(&e->ip_info.ip));
        xEventGroupSetBits(s_ev, GOT_IP);
    }
}

static const char *reason_hint(int r)
{
    switch (r) {
    case WIFI_REASON_NO_AP_FOUND:
        return "找不到这个热点：名字不对，或者热点开在 5GHz（这块板只支持 2.4GHz）";
    case WIFI_REASON_AUTH_FAIL:
    case WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT:
    case WIFI_REASON_HANDSHAKE_TIMEOUT:
        return "密码可能不对";
    case 0:
        return "一直没连上，也没收到断开原因";
    default:
        return "其他原因";
    }
}

#ifdef CONFIG_EINK_STATIC_IP_ON
/* 固定 IP（可选，默认关）：省掉 DHCP 的约 1 秒。地址要先在路由器上保留给这块屏，免得和别的设备撞。
 * 网关同时当 DNS 用（服务端地址一般直接写 IP，用不上 DNS）。写得不对就退回 DHCP。 */
static void use_static_ip(esp_netif_t *netif)
{
    esp_netif_ip_info_t ip = {0};
    if (esp_netif_str_to_ip4(CONFIG_EINK_STATIC_IP, &ip.ip) != ESP_OK ||
        esp_netif_str_to_ip4(CONFIG_EINK_STATIC_GW, &ip.gw) != ESP_OK ||
        esp_netif_str_to_ip4(CONFIG_EINK_STATIC_NETMASK, &ip.netmask) != ESP_OK) {
        ESP_LOGW(TAG, "固定 IP 的设置写得不对，改用 DHCP");
        return;
    }
    esp_netif_dhcpc_stop(netif);
    if (esp_netif_set_ip_info(netif, &ip) != ESP_OK) {
        ESP_LOGW(TAG, "设固定 IP 失败，改用 DHCP");
        esp_netif_dhcpc_start(netif);
        return;
    }
    esp_netif_dns_info_t dns = {0};
    dns.ip.type = ESP_IPADDR_TYPE_V4;
    dns.ip.u_addr.ip4 = ip.gw;
    esp_netif_set_dns_info(netif, ESP_NETIF_DNS_MAIN, &dns);
    ESP_LOGI(TAG, "用固定 IP");
}
#endif

static bool wait_ip(int timeout_ms)
{
    if (timeout_ms <= 0) return false;
    return xEventGroupWaitBits(s_ev, GOT_IP, pdFALSE, pdTRUE, pdMS_TO_TICKS(timeout_ms)) & GOT_IP;
}

static void wifi_init(void)
{
    /* Wi-Fi 库每次连上都在 INFO 级别打印 "connected with <网络名>, ... bssid = <路由器 MAC>"，
     * 日志要交回仓库，所以把它的日志压到 WARN。地址、信号、断开原因由本文件自己打印。 */
    esp_log_level_set("wifi", ESP_LOG_WARN);
    s_ev = xEventGroupCreate();
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_t *netif = esp_netif_create_default_wifi_sta();
#ifdef CONFIG_EINK_STATIC_IP_ON
    use_static_ip(netif);
#else
    (void)netif;
#endif
    wifi_init_config_t ic = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&ic));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));   /* 不让 Wi-Fi 驱动把密码再存一份到 nvs */
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_wifi, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_wifi, NULL));
}

esp_err_t net_wifi_connect(const char *ssid, const char *pass, const net_ap_t *hint, int timeout_ms, int *rssi)
{
    if (!s_ev) wifi_init();
    xEventGroupClearBits(s_ev, GOT_IP);
    s_last_reason = 0;
    s_hold = false;
    wifi_config_t wc = {0};
    /* ssid 字段是 32 字节、不要求结尾的 0：正好 32 字节的名字用 strlcpy 会丢最后一个字节 */
    memcpy(wc.sta.ssid, ssid, strnlen(ssid, sizeof(wc.sta.ssid)));
    strlcpy((char *)wc.sta.password, pass, sizeof(wc.sta.password));
    bool hinted = hint && hint->channel;
    s_fast = false;
    if (hinted) {
        wc.sta.channel = hint->channel;
        memcpy(wc.sta.bssid, hint->bssid, sizeof(wc.sta.bssid));
        wc.sta.bssid_set = true;
    }
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wc));
    ESP_ERROR_CHECK(esp_wifi_start());
    if (!hinted) return net_wifi_wait(timeout_ms, rssi);

    int first = timeout_ms < HINT_MS ? timeout_ms : HINT_MS;
    if (wait_ip(first)) {
        s_fast = true;
        return net_wifi_wait(0, rssi);
    }
    ESP_LOGI(TAG, "按上次的信道和路由器 %d 秒没连上（断开原因 %d），改成全信道扫描", first / 1000, s_last_reason);
    s_hold = true;
    esp_wifi_disconnect();
    wc.sta.channel = 0;
    memset(wc.sta.bssid, 0, sizeof(wc.sta.bssid));
    wc.sta.bssid_set = false;
    esp_wifi_set_config(WIFI_IF_STA, &wc);
    s_hold = false;
    esp_wifi_connect();
    return net_wifi_wait(timeout_ms - first, rssi);
}

bool net_wifi_fast(void)
{
    return s_fast;
}

esp_err_t net_wifi_wait(int timeout_ms, int *rssi)
{
    EventBits_t bits = xEventGroupWaitBits(s_ev, GOT_IP, pdFALSE, pdTRUE, pdMS_TO_TICKS(timeout_ms));
    if (!(bits & GOT_IP)) {
        ESP_LOGW(TAG, "%d 秒内没连上 Wi-Fi，最后一次断开原因 %d：%s", timeout_ms / 1000, s_last_reason,
                 reason_hint(s_last_reason));
        return ESP_ERR_TIMEOUT;
    }
    wifi_ap_record_t ap = {0};
    esp_err_t err = esp_wifi_sta_get_ap_info(&ap);
    *rssi = err == ESP_OK ? ap.rssi : 0;
    return err;
}

esp_err_t net_wifi_ap(net_ap_t *out)
{
    wifi_ap_record_t ap = {0};
    esp_err_t err = esp_wifi_sta_get_ap_info(&ap);
    memset(out, 0, sizeof(*out));
    if (err == ESP_OK) {
        out->channel = ap.primary;
        memcpy(out->bssid, ap.bssid, sizeof(out->bssid));
    }
    return err;
}

void net_wifi_off(void)
{
    s_hold = true;   /* 关的时候会来一个断开事件，别再去连 */
    esp_wifi_stop();
}

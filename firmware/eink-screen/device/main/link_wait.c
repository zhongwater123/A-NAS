/* 0.2.10：连上 Wi-Fi 后，先确认和热点（路由器）之间真的通了，再发请求。
 *
 * 为什么：实验 NAS 的手机直连热点（USB 网卡 MT7612U），同一台屏隔 1 分钟左右就重新连上来时，
 * 头 9–12 秒几乎发不出包给屏：ping 丢一半到全部，通的那几个也要 100 ms 左右（正常 20–40 ms）。
 * 这时发 HTTPS 请求，TCP 都连不上，10 秒后超时放弃，屏就要等 5 分钟后再来（#932，12-07 实测）。
 * 隔 5 分钟以上再连从来没出过这个问题；1 分钟这一档是给插着电的屏用的，多醒十来秒不费电池。
 *
 * 做法：ping 网关（NAS 热点不发网关，就 ping DNS 服务器，也就是 NAS 自己），一轮小包 2 个、大包 2 个：
 *   - 全回：通了，去问；
 *   - 回了一部分：时通时断，接着 ping，直到全回或等到 max_ms，然后照样去问；
 *   - 一个都没回过：这个网络不回 ping，不等，直接去问。 */
#include "link_wait.h"

#include <stdbool.h>
#include <stdint.h>

#include "esp_log.h"
#include "esp_netif.h"
#include "esp_task_wdt.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "lwip/ip_addr.h"
#include "ping/ping_sock.h"

static const char *TAG = "link";

typedef struct {
    int ok;
    uint32_t max_ms;
    SemaphoreHandle_t done;
} result_t;

static void on_ok(esp_ping_handle_t h, void *a)
{
    result_t *r = a;
    uint32_t t = 0;
    esp_ping_get_profile(h, ESP_PING_PROF_TIMEGAP, &t, sizeof(t));
    r->ok++;
    if (t > r->max_ms) r->max_ms = t;
}

static void on_end(esp_ping_handle_t h, void *a)
{
    (void)h;
    xSemaphoreGive(((result_t *)a)->done);
}

/* 网关；没有网关（NAS 热点 DHCP 不发）就用 DNS 服务器 */
static bool target(ip_addr_t *out)
{
    esp_netif_t *netif = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    esp_netif_ip_info_t ip;
    esp_netif_dns_info_t dns;
    if (!netif) return false;
    if (esp_netif_get_ip_info(netif, &ip) == ESP_OK && ip.gw.addr != 0) {
        ip_addr_set_ip4_u32(out, ip.gw.addr);
        return true;
    }
    if (esp_netif_get_dns_info(netif, ESP_NETIF_DNS_MAIN, &dns) == ESP_OK && dns.ip.u_addr.ip4.addr != 0) {
        ip_addr_set_ip4_u32(out, dns.ip.u_addr.ip4.addr);
        return true;
    }
    return false;
}

/* 发 count 个 size 字节的 ping，每个最多等 500 ms；返回收到几个 */
static result_t ping(const ip_addr_t *dst, int size, int count)
{
    result_t r = {.done = xSemaphoreCreateBinary()};
    esp_ping_config_t cfg = ESP_PING_DEFAULT_CONFIG();
    cfg.target_addr = *dst;
    cfg.count = count;
    cfg.interval_ms = 20;
    cfg.timeout_ms = 500;
    cfg.data_size = size;
    esp_ping_callbacks_t cbs = {.cb_args = &r, .on_ping_success = on_ok, .on_ping_end = on_end};
    esp_ping_handle_t h = NULL;
    if (r.done && esp_ping_new_session(&cfg, &cbs, &h) == ESP_OK && esp_ping_start(h) == ESP_OK) {
        /* 分段等，每段喂一次看门狗；最多等到正常用时的两倍多，回调不会晚于这个时间 */
        for (int i = 0; i < count * 2 + 4 && xSemaphoreTake(r.done, pdMS_TO_TICKS(300)) != pdTRUE; i++) {
            esp_task_wdt_reset();
        }
        esp_task_wdt_reset();
    }
    if (h) esp_ping_delete_session(h);
    if (r.done) vSemaphoreDelete(r.done);
    return r;
}

void link_wait(int max_ms)
{
    ip_addr_t dst;
    if (!target(&dst)) return;
    int64_t start = esp_timer_get_time() / 1000;
    bool any = false;
    for (int round = 1;; round++) {
        result_t s = ping(&dst, 32, 2), b = ping(&dst, 1400, 2);
        int64_t spent = esp_timer_get_time() / 1000 - start;
        unsigned slow = (unsigned)(s.max_ms > b.max_ms ? s.max_ms : b.max_ms);
        if (s.ok + b.ok == 4) {
            ESP_LOGI(TAG, "ping 热点 4/4，最慢 %u ms%s", slow, round > 1 ? "，通了" : "");
            if (round > 1) ESP_LOGW(TAG, "热点时通时断，等了 %lld ms 才通", spent);
            return;
        }
        any = any || s.ok + b.ok > 0;
        if (!any) {
            ESP_LOGW(TAG, "ping 热点一个都没回：这个网络不回 ping，不等了");
            return;
        }
        ESP_LOGW(TAG, "ping 热点 %d/4，最慢 %u ms：时通时断（已等 %lld ms）", s.ok + b.ok, slow, spent);
        if (spent >= max_ms) {
            ESP_LOGW(TAG, "等到 %lld ms 还没全通，照样去问", spent);
            return;
        }
    }
}

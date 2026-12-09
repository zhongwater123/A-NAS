#include "net.h"
#include "protocol.h"
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include "esp_crt_bundle.h"
#include "esp_http_client.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "lwip/sockets.h"

typedef struct { char *hash; int cap; bool seen; bool bad; } headers_t;
typedef struct { int socket; SemaphoreHandle_t finished; } deadline_t;

/* The SDK can loop inside fetch_headers/read while a peer trickles bytes.
 * Interrupt that socket independently; never free the client from another task. */
static void deadline_expired(void *arg)
{
    deadline_t *d = arg;
    shutdown(d->socket, SHUT_RDWR);
    xSemaphoreGive(d->finished);
}

static esp_err_t on_http(esp_http_client_event_t *e)
{
    headers_t *c = e->user_data;
    if (e->event_id == HTTP_EVENT_ON_HEADER && c && c->hash &&
        strcasecmp(e->header_key, "X-Content-Hash") == 0) {
        if (c->seen || !device_valid_hash(e->header_value) || c->cap < 17) c->bad = true;
        else strcpy(c->hash, e->header_value);
        c->seen = true;
    }
    return ESP_OK;
}

/* This is a deadline for the entire request, not ten seconds for every body read. */
static bool budget(esp_http_client_handle_t h, int64_t deadline)
{
    int64_t ms = (deadline - esp_timer_get_time()) / 1000;
    if (ms <= 0) return false;
    return esp_http_client_set_timeout_ms(h, (int)ms) == ESP_OK;
}

int net_get(const char *url, const char *token, uint8_t *buf, int cap, int *len, char *hash, int hash_cap,
            int timeout_ms)
{
    headers_t ctx = {hash, hash_cap, false, false};
    if (hash && hash_cap > 0) hash[0] = 0;
    *len = 0;
    if (cap <= 0 || (hash && hash_cap < 17)) return -2;
    /* 最多 10 秒（0.1.3 真机验过的截止时间）；这次醒来剩的时间不够时更短 */
    if (timeout_ms > 10000) timeout_ms = 10000;
    if (timeout_ms <= 0) return -1;
    int64_t deadline = esp_timer_get_time() + (int64_t)timeout_ms * 1000;
    /* 0.2.6：服务端地址可以是 https://（A-NAS 的手机直连热点只给 HTTPS）。证书用 ESP-IDF 自带的公共根证书包校验，
     * 主机名按地址里的域名核对；校验不过就连不上，绝不跳过——令牌在请求头里。http:// 地址不受影响。
     * 证书的有效期不查（MBEDTLS_HAVE_TIME_DATE 关着）：醒来时时钟芯片的时间可能不对，要等问完服务端才校准。 */
    esp_http_client_config_t cfg = {.url=url, .event_handler=on_http, .user_data=&ctx,
                                   .timeout_ms=timeout_ms, .disable_auto_redirect=true,
                                   .crt_bundle_attach=esp_crt_bundle_attach};
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    if (!h) return -1;
    deadline_t guard = {.socket = -1, .finished = NULL};
    esp_timer_handle_t timer = NULL;
    bool armed = false;
    char auth[96];
    int status = -1;
    int auth_len = snprintf(auth, sizeof(auth), "Bearer %s", token);
    if (auth_len < 0 || auth_len >= sizeof(auth)) goto done;
    if (esp_http_client_set_header(h, "Authorization", auth) != ESP_OK) goto done;
    if (!budget(h, deadline) || esp_http_client_open(h, 0) != ESP_OK) goto done;
    if (!budget(h, deadline)) goto done;
    guard.socket = esp_http_client_get_socket(h);
    guard.finished = xSemaphoreCreateBinary();
    if (guard.socket < 0 || !guard.finished) goto done;
    esp_timer_create_args_t args = {.callback = deadline_expired, .arg = &guard,
                                    .dispatch_method = ESP_TIMER_TASK, .name = "http-deadline"};
    if (esp_timer_create(&args, &timer) != ESP_OK) goto done;
    int64_t remaining = deadline - esp_timer_get_time();
    if (remaining <= 0 || esp_timer_start_once(timer, remaining) != ESP_OK) goto done;
    armed = true;
    int64_t cl = esp_http_client_fetch_headers(h);
    if (cl < 0 || ctx.bad) goto done;
    status = esp_http_client_get_status_code(h);
    if (status != 200) goto done;  /* Never follow a redirect or consume an error body. */
    if (cl > cap) { status = -2; goto done; }
    while (*len < cap) {
        if (!budget(h, deadline)) { status = -1; goto done; }
        int n = esp_http_client_read(h, (char *)buf + *len, cap - *len);
        if (n < 0) { status = -1; goto done; }
        if (n == 0) break;
        *len += n;
    }
    if (*len == cap && !esp_http_client_is_complete_data_received(h)) {
        char extra;
        if (!budget(h, deadline)) { status = -1; goto done; }
        int n = esp_http_client_read(h, &extra, 1);
        if (n > 0) { status = -2; goto done; }
        if (n < 0) { status = -1; goto done; }
    }
    if (ctx.bad || esp_timer_get_time() >= deadline || !esp_http_client_is_complete_data_received(h) ||
        (cl > 0 && cl != *len)) status = -1;
done:
    if (status != 200 && hash) hash[0] = 0;
    /* A one-shot is unarmed before its callback starts. If stop loses that race,
     * wait until shutdown has finished before closing/reusing the descriptor or
     * releasing the callback's stack/semaphore. */
    if (armed && esp_timer_stop(timer) != ESP_OK) xSemaphoreTake(guard.finished, portMAX_DELAY);
    if (timer) esp_timer_delete(timer);
    if (guard.finished) vSemaphoreDelete(guard.finished);
    esp_http_client_close(h);
    esp_http_client_cleanup(h);
    return status;
}

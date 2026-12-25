#include "wake_logic.h"

#include <stdio.h>
#include <string.h>

/* ---- 时间 ---- */

static bool leap(int y)
{
    return (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
}

static int month_days(int y, int m)
{
    static const int d[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    return m == 2 && leap(y) ? 29 : d[m - 1];
}

bool wl_valid_time(int y, int mon, int day, int h, int mi, int s)
{
    return y >= 2000 && y <= 2099 && mon >= 1 && mon <= 12 && day >= 1 && day <= month_days(y, mon) && h >= 0 &&
           h <= 23 && mi >= 0 && mi <= 59 && s >= 0 && s <= 59;
}

wl_secs_t wl_secs(int y, int mon, int day, int h, int mi, int s)
{
    int64_t days = 0;
    for (int yy = 2000; yy < y; yy++) days += leap(yy) ? 366 : 365;
    for (int m = 1; m < mon; m++) days += month_days(y, m);
    days += day - 1;
    return ((days * 24 + h) * 60 + mi) * 60 + s;
}

void wl_split(wl_secs_t t, int *y, int *mon, int *day, int *h, int *mi, int *s)
{
    if (t < 0) t = 0;
    *s = (int)(t % 60);
    *mi = (int)(t / 60 % 60);
    *h = (int)(t / 3600 % 24);
    int64_t days = t / 86400;
    int yy = 2000;
    while (days >= (leap(yy) ? 366 : 365)) days -= leap(yy++) ? 366 : 365;
    int m = 1;
    while (days >= month_days(yy, m)) days -= month_days(yy, m++);
    *y = yy;
    *mon = m;
    *day = (int)days + 1;
}

static bool digits(const char *s, int n, int *out)
{
    *out = 0;
    for (int i = 0; i < n; i++) {
        if (s[i] < '0' || s[i] > '9') return false;
        *out = *out * 10 + (s[i] - '0');
    }
    return true;
}

bool wl_parse_time(const char *s, wl_secs_t *out)
{
    int y, mo, d, h, mi, se;
    if (!s || strlen(s) != 19 || s[4] != '-' || s[7] != '-' || s[10] != 'T' || s[13] != ':' || s[16] != ':')
        return false;
    if (!digits(s, 4, &y) || !digits(s + 5, 2, &mo) || !digits(s + 8, 2, &d) || !digits(s + 11, 2, &h) ||
        !digits(s + 14, 2, &mi) || !digits(s + 17, 2, &se) || !wl_valid_time(y, mo, d, h, mi, se))
        return false;
    *out = wl_secs(y, mo, d, h, mi, se);
    return true;
}

bool wl_reply_times(const char *server_time, const char *next_at, wl_secs_t *server, wl_secs_t *next)
{
    return wl_parse_time(server_time, server) && wl_parse_time(next_at, next) && *next > *server &&
           *next - *server <= 24 * 3600;
}

wl_secs_t wl_alarm_time(wl_secs_t target, wl_secs_t now)
{
    return target < now + WL_MIN_LEAD_S ? now + WL_MIN_LEAD_S : target;
}

/* ---- 失败退避 ---- */

wl_secs_t wl_backoff_next(wl_secs_t first, wl_secs_t now)
{
    static const int steps[] = {5 * 60, 15 * 60, 30 * 60, 60 * 60};
    if (now < first) first = now;
    for (size_t i = 0; i < sizeof(steps) / sizeof(*steps); i++) {
        if (first + steps[i] > now) return first + steps[i];
    }
    return first + ((now - first) / 3600 + 1) * 3600;
}

int wl_first_try_ms(int left_ms)
{
    return left_ms >= WL_TRY_MS + WL_RETRY_MIN_MS ? WL_TRY_MS : left_ms;
}

bool wl_should_retry(int status, int left_ms)
{
    return status == -1 && left_ms >= WL_RETRY_MIN_MS;
}

bool wl_should_paste_bar(wl_secs_t first, wl_secs_t now, bool bar, bool have_bar, bool manual)
{
    return !bar && have_bar && (manual || now - first >= WL_BAR_AFTER_S - 60);
}

bool wl_low_battery(int pct, int mv, int usb, int pct_min, int mv_min)
{
    if (usb == 1) return false;   /* 充着电按 PWR 要能恢复 */
    return (pct >= 0 && pct <= pct_min) || (mv > 0 && mv < mv_min);
}

void wl_paste_bar(uint8_t *img, const uint8_t *bar)
{
    for (int y = 0; y < WL_BAR_ROWS; y++) {
        memcpy(img + (WL_BAR_Y + y) * WL_ROW_BYTES, bar + y * WL_BAR_ROW_BYTES, WL_BAR_ROW_BYTES);
    }
}

/* ---- 局刷 ---- */

size_t wl_partial_bytes(wl_rect_t r)
{
    if (r.x0 < 0 || r.y0 < 0 || r.x1 > 800 || r.y1 > 480 || r.x0 >= r.x1 || r.y0 >= r.y1 || r.x0 % 8 || r.x1 % 8)
        return 0;
    /* 驱动（upstream/EPD_3in97.cpp 的 EPD_3IN97_Display_Partial）开头把 x 换成字节：两边都对齐 8 时就是各除以 8；
     * 然后每行 (x1 - x0) / 8 字节、一共 (y1 - y0) 行，从图的开头连续读 */
    return (size_t)(r.x1 - r.x0) / 8 * (size_t)(r.y1 - r.y0);
}

bool wl_use_partial(bool enabled, bool want, bool slot_ok, bool dirty)
{
    return enabled && want && slot_ok && !dirty;
}

/* ---- 怎么醒的 ---- */

wl_wake_t wl_classify_wake(const wl_wake_in_t *in)
{
    if (in->alarm) return WL_WAKE_ALARM;
    if (in->key_down && in->held_ms >= WL_LONG_PRESS_MS) return WL_WAKE_LONG;
    if (in->key_down || in->key_line || in->key_irq) return WL_WAKE_SHORT;
    return WL_WAKE_OTHER;
}

const char *wl_wake_name(wl_wake_t w)
{
    switch (w) {
    case WL_WAKE_ALARM: return "alarm";
    case WL_WAKE_SHORT:
    case WL_WAKE_LONG: return "key";
    default: return "other";
    }
}

/* ---- 上报字段 ---- */

bool wl_url_encode(const char *in, char *out, size_t cap)
{
    static const char hex[] = "0123456789ABCDEF";
    size_t j = 0;
    for (const unsigned char *p = (const unsigned char *)in; *p; p++) {
        bool plain = (*p >= '0' && *p <= '9') || (*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') ||
                     strchr("-_.~", *p);
        if (j + (plain ? 1 : 3) >= cap) return false;
        if (plain) {
            out[j++] = (char)*p;
        } else {
            out[j++] = '%';
            out[j++] = hex[*p >> 4];
            out[j++] = hex[*p & 15];
        }
    }
    if (j >= cap) return false;
    out[j] = '\0';
    return true;
}

/* 往 out 后面接 "&key=编码后的值" */
static bool add(char *out, size_t cap, size_t *n, const char *key, const char *val)
{
    char enc[200];
    if (!wl_url_encode(val, enc, sizeof(enc))) return false;
    int k = snprintf(out + *n, cap - *n, "%s%s=%s", *n ? "&" : "", key, enc);
    if (k < 0 || (size_t)k >= cap - *n) return false;
    *n += (size_t)k;
    return true;
}

static bool add_int(char *out, size_t cap, size_t *n, const char *key, long long v)
{
    char s[24];
    snprintf(s, sizeof(s), "%lld", v);
    return add(out, cap, n, key, s);
}

bool wl_next_query(char *out, size_t cap, const wl_report_t *r)
{
    size_t n = 0;
    if (!cap) return false;
    out[0] = '\0';
    bool ok = add(out, cap, &n, "mode", "bw") && add(out, cap, &n, "partial", r->partial ? "1" : "0") &&
              add(out, cap, &n, "shown", r->shown ? r->shown : "") && add(out, cap, &n, "dirty", r->dirty ? "1" : "0");
    if (ok && r->bat >= 0 && r->bat <= 100) ok = add_int(out, cap, &n, "bat", r->bat);
    if (ok && r->mv > 0) ok = add_int(out, cap, &n, "mv", r->mv);
    if (ok && r->chg >= 0) ok = add_int(out, cap, &n, "chg", r->chg ? 1 : 0);
    if (ok && r->usb >= 0) ok = add_int(out, cap, &n, "usb", r->usb ? 1 : 0);
    if (ok && r->fw && r->fw[0]) ok = add(out, cap, &n, "fw", r->fw);
    if (ok && r->rssi < 0) ok = add_int(out, cap, &n, "rssi", r->rssi);
    if (ok) ok = add_int(out, cap, &n, "awake_ms", r->awake_ms);
    if (ok && r->wake) ok = add(out, cap, &n, "wake", r->wake);
    if (ok && r->reset) ok = add(out, cap, &n, "reset", r->reset);
    if (ok && r->fail && r->fail[0]) ok = add(out, cap, &n, "fail", r->fail);
    if (ok && r->hist && r->hist[0]) ok = add(out, cap, &n, "hist", r->hist);
    if (ok && r->force_manual) ok = add(out, cap, &n, "force", "手动");
    if (ok && r->climate) ok = add_int(out, cap, &n, "tc", r->tc) && add_int(out, cap, &n, "rh", r->rh);
    if (!ok) out[0] = '\0';
    return ok;
}

/* ---- 最近几次醒来 ---- */

static bool hist_char(char c)
{
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '-';
}

void wl_hist_add(char *h, size_t cap, const char *item)
{
    if (!cap || !item || !item[0]) return;
    size_t n = strlen(item), len = strnlen(h, cap);
    if (len == cap) len = 0;   /* 没有结尾的 0：当作空的 */
    if (n > cap - 1) {   /* 单条就放不下（不会发生，条目最长约 35 个字符）：只留它的前一段 */
        n = cap - 1;
        len = 0;
    }
    /* 从前面整条丢掉最旧的，直到 旧记录 + '.' + item 放得下 */
    while (len && len + 1 + n > cap - 1) {
        char *dot = memchr(h, '.', len);
        if (!dot) {
            len = 0;
            break;
        }
        size_t cut = (size_t)(dot - h) + 1;
        memmove(h, h + cut, len - cut);
        len -= cut;
    }
    if (len) h[len++] = '.';
    for (size_t i = 0; i < n; i++) h[len++] = hist_char(item[i]) ? item[i] : '-';
    h[len] = '\0';
}

/* ---- 温湿度（SHTC3） ---- */

uint8_t wl_crc8_sensirion(const uint8_t *d, size_t n)
{
    uint8_t crc = 0xFF;
    for (size_t i = 0; i < n; i++) {
        crc ^= d[i];
        for (int b = 0; b < 8; b++) crc = (uint8_t)((crc & 0x80) ? (crc << 1) ^ 0x31 : crc << 1);
    }
    return crc;
}

bool wl_shtc3_parse(const uint8_t raw[6], int *tc, int *rh)
{
    if (wl_crc8_sensirion(raw, 2) != raw[2] || wl_crc8_sensirion(raw + 3, 2) != raw[5]) return false;
    long st = ((long)raw[0] << 8) | raw[1], sh = ((long)raw[3] << 8) | raw[4];
    /* T = -45 + 175·S/65536（℃），报温度×10，四舍五入；RH = 100·S/65536（%），取整 */
    *tc = (int)((1750 * st + 32768) / 65536) - 450;
    int h = (int)((100 * sh + 32768) / 65536);
    *rh = h > 100 ? 100 : h;
    return true;
}

/* ---- 其他 ---- */

int wl_median3(int a, int b, int c)
{
    if (a > b) { int t = a; a = b; b = t; }
    if (b > c) b = c;
    return a > b ? a : b;
}

uint32_t wl_crc32(uint32_t crc, const void *data, size_t len)
{
    const uint8_t *p = data;
    crc = ~crc;
    while (len--) {
        crc ^= *p++;
        for (int k = 0; k < 8; k++) crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1)));
    }
    return ~crc;
}

/* ---- nvs 里的小状态 ----
 * 布局（小端）：0 版本 | 1 标志（bit0 dirty，bit1 failing，bit2 bar）| 2–9 first_fail | 10–13 awake_ms | 14–37 fail |
 *               38 信道 | 39–44 路由器地址 | 45–47 留空 | 48–51 前 48 字节的 CRC32 */
#define STATE_VERSION 1

static void put_le(uint8_t *p, uint64_t v, int n)
{
    for (int i = 0; i < n; i++) p[i] = (uint8_t)(v >> (8 * i));
}

static uint64_t get_le(const uint8_t *p, int n)
{
    uint64_t v = 0;
    for (int i = n - 1; i >= 0; i--) v = v << 8 | p[i];
    return v;
}

void wl_state_pack(const wl_state_t *s, uint8_t out[WL_STATE_BYTES])
{
    memset(out, 0, WL_STATE_BYTES);
    out[0] = STATE_VERSION;
    out[1] = (s->dirty ? 1 : 0) | (s->failing ? 2 : 0) | (s->bar ? 4 : 0);
    put_le(out + 2, (uint64_t)s->first_fail, 8);
    put_le(out + 10, s->awake_ms, 4);
    for (int i = 0; i < 23 && s->fail[i]; i++) out[14 + i] = (uint8_t)s->fail[i];   /* 最多 23 个字符，第 24 个字节一定是 0 */
    out[38] = s->channel;
    memcpy(out + 39, s->bssid, 6);
    put_le(out + 48, wl_crc32(0, out, 48), 4);
}

bool wl_state_unpack(const uint8_t *in, size_t len, wl_state_t *s)
{
    memset(s, 0, sizeof(*s));
    if (!in || len != WL_STATE_BYTES || in[0] != STATE_VERSION || get_le(in + 48, 4) != wl_crc32(0, in, 48) ||
        in[37] != 0)
        return false;
    s->dirty = in[1] & 1;
    s->failing = (in[1] & 2) != 0;
    s->bar = (in[1] & 4) != 0;   /* 旧版没有这一位，读出来是 0 */
    s->first_fail = (wl_secs_t)get_le(in + 2, 8);
    s->awake_ms = (uint32_t)get_le(in + 10, 4);
    memcpy(s->fail, in + 14, 24);
    s->channel = in[38];
    memcpy(s->bssid, in + 39, 6);
    return true;
}

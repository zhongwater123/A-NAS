/* 醒来流程里不碰硬件的部分（wake_logic.c、slot_store.c）的单元测试。不用板子、不用网络、不用凭据。 */
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "slot_store.h"
#include "wake_logic.h"

static int checks;
#define CHECK(x) do { assert(x); checks++; } while (0)
#define MIN 60
#define HOUR 3600

static void test_time(void)
{
    wl_secs_t t;
    CHECK(wl_secs(2000, 1, 1, 0, 0, 0) == 0);
    CHECK(wl_secs(2000, 3, 1, 0, 0, 0) == (31 + 29) * 86400LL);   /* 2000 年是闰年 */
    CHECK(wl_parse_time("2026-11-19T07:00:00", &t));
    int y, mo, d, h, mi, s;
    wl_split(t, &y, &mo, &d, &h, &mi, &s);
    CHECK(y == 2026 && mo == 11 && d == 19 && h == 7 && mi == 0 && s == 0);
    /* 每天走一遍，拆开再拼回来一致（覆盖闰年 2 月 29 日、年底） */
    for (wl_secs_t x = 0; x < wl_secs(2099, 12, 31, 0, 0, 0); x += 86400 + 3601) {
        wl_split(x, &y, &mo, &d, &h, &mi, &s);
        CHECK(wl_valid_time(y, mo, d, h, mi, s) && wl_secs(y, mo, d, h, mi, s) == x);
    }
    CHECK(wl_parse_time("2028-02-29T23:59:59", &t));
    const char *bad[] = {"", "2026-11-19 07:00:00", "2026-11-19T07:00", "2026-11-19T07:00:00Z", "2026-13-01T00:00:00",
                         "2027-02-29T00:00:00", "2026-11-19T24:00:00", "1999-12-31T23:59:59", "2026-11-1aT07:00:00",
                         "+026-11-19T07:00:00"};
    for (size_t i = 0; i < sizeof(bad) / sizeof(*bad); i++) CHECK(!wl_parse_time(bad[i], &t));
    CHECK(!wl_parse_time(NULL, &t));
    CHECK(!wl_valid_time(2026, 4, 31, 0, 0, 0) && !wl_valid_time(2100, 1, 1, 0, 0, 0));
}

static void test_reply_and_alarm(void)
{
    wl_secs_t sv, nx;
    CHECK(wl_reply_times("2026-11-19T10:00:00", "2026-11-19T10:15:00", &sv, &nx) && nx - sv == 15 * MIN);
    /* 夜里：22 点来问给到第二天 7 点；跨月、跨年 */
    CHECK(wl_reply_times("2026-11-30T22:30:05", "2026-12-01T07:00:00", &sv, &nx));
    CHECK(wl_reply_times("2026-12-31T23:00:00", "2027-01-01T07:00:00", &sv, &nx) && nx - sv == 8 * HOUR);
    CHECK(!wl_reply_times("2026-11-19T10:00:00", "2026-11-19T10:00:00", &sv, &nx));   /* 不在之后 */
    CHECK(!wl_reply_times("2026-11-19T10:00:00", "2026-11-19T09:59:59", &sv, &nx));
    CHECK(!wl_reply_times("2026-11-19T10:00:00", "2026-11-20T10:00:01", &sv, &nx));   /* 超过 24 小时 */
    CHECK(wl_reply_times("2026-11-19T10:00:00", "2026-11-20T10:00:00", &sv, &nx));
    CHECK(!wl_reply_times("", "2026-11-19T10:15:00", &sv, &nx));
    CHECK(!wl_reply_times("2026-11-19T10:00:00", NULL, &sv, &nx));
    CHECK(wl_alarm_time(1000, 100) == 1000);
    CHECK(wl_alarm_time(1000, 990) == 990 + WL_MIN_LEAD_S);   /* 醒着醒过了头：至少往后推 15 秒 */
    CHECK(wl_alarm_time(0, 990) == 990 + WL_MIN_LEAD_S);
}

static void test_backoff(void)
{
    const wl_secs_t f = 1000000;
    /* 第一次失败时问下一次：5 分钟后；然后 15、30、60，之后每 60 分钟 */
    wl_secs_t now = f, seen[8];
    for (int i = 0; i < 8; i++) {
        now = wl_backoff_next(f, now) + 2;   /* 闹钟到点，开机花 2 秒 */
        seen[i] = now - 2 - f;
    }
    const wl_secs_t want[] = {5 * MIN, 15 * MIN, 30 * MIN, 60 * MIN, 120 * MIN, 180 * MIN, 240 * MIN, 300 * MIN};
    for (int i = 0; i < 8; i++) CHECK(seen[i] == want[i]);
    CHECK(wl_backoff_next(f, f + 60 * MIN) == f + 120 * MIN);   /* 正好在第 60 分钟 */
    CHECK(wl_backoff_next(f, f + 59 * MIN) == f + 60 * MIN);
    CHECK(wl_backoff_next(f, f + 4 * MIN) == f + 5 * MIN);      /* 中间短按了一次：照原表，不重算 */
    CHECK(wl_backoff_next(f, f + 10 * HOUR + 1) == f + 11 * HOUR);
    CHECK(wl_backoff_next(f, f - 100) == f - 100 + 5 * MIN);    /* 时钟往回跳了：从现在重新算 */

    /* 一次醒来里再问一次：够分两次才切，第一次只给 6 秒 */
    CHECK(wl_first_try_ms(10000) == WL_TRY_MS);
    CHECK(wl_first_try_ms(WL_TRY_MS + WL_RETRY_MIN_MS) == WL_TRY_MS);
    CHECK(wl_first_try_ms(WL_TRY_MS + WL_RETRY_MIN_MS - 1) == WL_TRY_MS + WL_RETRY_MIN_MS - 1);   /* 不够分两次：全给第一次 */
    CHECK(wl_first_try_ms(0) == 0);
    CHECK(wl_should_retry(-1, WL_RETRY_MIN_MS));
    CHECK(!wl_should_retry(-1, WL_RETRY_MIN_MS - 1));   /* 剩的不够 */
    CHECK(!wl_should_retry(200, 9000));
    CHECK(!wl_should_retry(401, 9000));                 /* 令牌不对：再问也一样 */
    CHECK(!wl_should_retry(403, 9000));
    CHECK(!wl_should_retry(-2, 9000));                  /* 内容太大 */
    /* 早早连上时：先 6 秒，失败后剩 4 秒，正好再问一次 */
    CHECK(wl_should_retry(-1, 10000 - wl_first_try_ms(10000)));

    /* 贴底条：满 60 分钟（留 1 分钟余量），屏上没贴过底条（第三个参数 bar），Flash 里有底条；闹钟叫醒的（manual=false） */
    CHECK(!wl_should_paste_bar(f, f + 30 * MIN, false, true, false));
    CHECK(!wl_should_paste_bar(f, f + 58 * MIN, false, true, false));
    CHECK(wl_should_paste_bar(f, f + 59 * MIN, false, true, false));
    CHECK(wl_should_paste_bar(f, f + 60 * MIN + 2, false, true, false));
    CHECK(!wl_should_paste_bar(f, f + 60 * MIN, true, true, false));   /* 已经贴过 */
    CHECK(!wl_should_paste_bar(f, f + 60 * MIN, false, false, false)); /* 从来没拿到过底条 */
    CHECK(wl_should_paste_bar(f, f + 5 * HOUR, false, true, false));    /* 之后才拿到底条也照贴 */
    /* 0.2.15：有人按了 PWR 没问到，第一次失败就贴，让人知道这次没更新上；贴过了、没有底条照样不贴 */
    CHECK(wl_should_paste_bar(f, f, false, true, true));
    CHECK(wl_should_paste_bar(f, f + 5 * MIN, false, true, true));
    CHECK(!wl_should_paste_bar(f, f, true, true, true));
    CHECK(!wl_should_paste_bar(f, f, false, false, true));
    /* 夜里没有 next_at：照样走同一张表；第 60 分钟那次（夜里也一样）贴上，之后每小时一次、不再贴 */
    wl_secs_t night = wl_secs(2026, 11, 19, 23, 10, 0);
    now = night;
    int pastes = 0;
    bool bar = false;
    for (int i = 0; i < 10; i++) {
        now = wl_backoff_next(night, now) + 3;
        if (wl_should_paste_bar(night, now, bar, true, false)) { pastes++; bar = true; CHECK(now - night == HOUR + 3); }
    }
    CHECK(pastes == 1);
}

static void test_low_battery(void)
{
    /* 阈值 8%、3500 mV */
    CHECK(wl_low_battery(8, 3700, 0, 8, 3500));     /* 刚到 8% */
    CHECK(wl_low_battery(0, 3600, 0, 8, 3500));
    CHECK(!wl_low_battery(9, 3700, 0, 8, 3500));
    CHECK(wl_low_battery(40, 3499, 0, 8, 3500));    /* 连 Wi-Fi 时电压掉下去：百分比还高也算 */
    CHECK(!wl_low_battery(40, 3500, 0, 8, 3500));
    CHECK(!wl_low_battery(3, 3300, 1, 8, 3500));    /* 插着 USB 一律不算 */
    CHECK(wl_low_battery(3, -1, -1, 8, 3500));      /* USB 读不到时只看读到的 */
    CHECK(!wl_low_battery(-1, -1, -1, 8, 3500));    /* 电源芯片读不出来：不关机 */
    CHECK(!wl_low_battery(-1, 3700, 0, 8, 3500));
    CHECK(wl_low_battery(85, 3900, 0, 90, 3500));   /* 验收时把阈值临时调到 90% */
}

static void test_paste(void)
{
    static uint8_t img[WL_EPD_BYTES], bar[WL_BAR_BYTES];
    memset(img, 0xFF, sizeof(img));
    for (int i = 0; i < WL_BAR_BYTES; i++) bar[i] = (uint8_t)(i % 251);
    wl_paste_bar(img, bar);
    for (int y = 0; y < 480; y++) {
        for (int x = 0; x < 100; x++) {
            uint8_t v = img[y * 100 + x];
            if (y >= 400 && x < 74) CHECK(v == bar[(y - 400) * 74 + x]);
            else CHECK(v == 0xFF);   /* 大肥鱼那一栏（x 592 起）和上面的待办不动 */
        }
    }
}

/* 照抄驱动 upstream/EPD_3in97.cpp 里 EPD_3IN97_Display_Partial 开头的 x 换算和字节数（UWORD 是 16 位） */
static unsigned driver_bytes(uint16_t Xstart, uint16_t Ystart, uint16_t Xend, uint16_t Yend)
{
    if ((Xstart % 8 + Xend % 8 == 8 && Xstart % 8 > Xend % 8) || Xstart % 8 + Xend % 8 == 0 || (Xend - Xstart) % 8 == 0) {
        Xstart = Xstart / 8;
        Xend = Xend / 8;
    } else {
        Xstart = Xstart / 8;
        Xend = Xend % 8 == 0 ? Xend / 8 : Xend / 8 + 1;
    }
    uint16_t Width = Xend - Xstart;
    return (uint32_t)Width * (Yend - Ystart);
}

static void test_partial(void)
{
    /* 底条那一块：x 0–591、y 400–479，驱动读的字节数正好是一张底条；整屏局刷正好是一整屏 */
    wl_rect_t b = WL_BAR_RECT, f = WL_FULL_RECT;
    CHECK(b.x0 == 0 && b.y0 == 400 && b.x1 == 592 && b.y1 == 480);
    CHECK(wl_partial_bytes(b) == WL_BAR_BYTES && driver_bytes(0, 400, 592, 480) == WL_BAR_BYTES);
    CHECK(wl_partial_bytes(f) == WL_EPD_BYTES && driver_bytes(0, 0, 800, 480) == WL_EPD_BYTES);
    /* 所有对齐 8 像素的块（y 抽几种），和驱动的算法一致 */
    for (int x0 = 0; x0 < 800; x0 += 8)
        for (int x1 = x0 + 8; x1 <= 800; x1 += 8)
            for (int y0 = 0; y0 < 480; y0 += 120)
                for (int y1 = y0 + 1; y1 <= 480; y1 += 119) {
                    wl_rect_t r = {x0, y0, x1, y1};
                    CHECK(wl_partial_bytes(r) == driver_bytes(x0, y0, x1, y1));
                }
    /* 不对齐、出界、空的块不认 */
    const wl_rect_t bad[] = {{4, 400, 592, 480}, {0, 400, 590, 480}, {0, 400, 808, 480}, {0, 400, 592, 481},
                             {-8, 0, 8, 1},      {0, 400, 0, 480},   {0, 480, 592, 480}, {8, 0, 0, 10}};
    for (size_t i = 0; i < sizeof(bad) / sizeof(*bad); i++) CHECK(wl_partial_bytes(bad[i]) == 0);
    /* 底条局刷的那一块和贴进整图的位置是同一块：把贴好的整图按这一块一行行抠出来，正好是底条 */
    static uint8_t img[WL_EPD_BYTES], bar[WL_BAR_BYTES], cut[WL_BAR_BYTES];
    memset(img, 0x5A, sizeof(img));
    for (int i = 0; i < WL_BAR_BYTES; i++) bar[i] = (uint8_t)(i * 7 % 253);
    wl_paste_bar(img, bar);
    int w = (b.x1 - b.x0) / 8;
    for (int y = b.y0; y < b.y1; y++) memcpy(cut + (y - b.y0) * w, img + y * WL_ROW_BYTES + b.x0 / 8, (size_t)w);
    CHECK(!memcmp(cut, bar, sizeof(bar)));
    /* 四样都满足才局刷 */
    for (int m = 0; m < 16; m++) {
        bool en = m & 1, want = m & 2, slot = m & 4, dirty = m & 8;
        CHECK(wl_use_partial(en, want, slot, dirty) == (en && want && slot && !dirty));
    }
}

static void test_wake(void)
{
    wl_wake_in_t in = {0};
    CHECK(wl_classify_wake(&in) == WL_WAKE_OTHER);   /* 插电池、插 USB、复位 */
    in.alarm = true;
    CHECK(wl_classify_wake(&in) == WL_WAKE_ALARM);
    in.key_down = true; in.held_ms = 5000;           /* 闹钟拉的是同一条线：闹钟优先，不当成按住 */
    CHECK(wl_classify_wake(&in) == WL_WAKE_ALARM);
    in = (wl_wake_in_t){.key_down = true, .held_ms = 1999};
    CHECK(wl_classify_wake(&in) == WL_WAKE_SHORT);
    in.held_ms = 2000;
    CHECK(wl_classify_wake(&in) == WL_WAKE_LONG);
    in = (wl_wake_in_t){.key_line = true};           /* 开机前就松开了：靠电源芯片记的开机原因 */
    CHECK(wl_classify_wake(&in) == WL_WAKE_SHORT);
    in = (wl_wake_in_t){.key_irq = true};
    CHECK(wl_classify_wake(&in) == WL_WAKE_SHORT);
    in = (wl_wake_in_t){.key_line = true, .held_ms = 3000};   /* 没按着就不算按住 */
    CHECK(wl_classify_wake(&in) == WL_WAKE_SHORT);
    CHECK(!strcmp(wl_wake_name(WL_WAKE_ALARM), "alarm") && !strcmp(wl_wake_name(WL_WAKE_SHORT), "key") &&
          !strcmp(wl_wake_name(WL_WAKE_LONG), "key") && !strcmp(wl_wake_name(WL_WAKE_OTHER), "other"));
}

static void test_query(void)
{
    char out[512], enc[32];
    CHECK(wl_url_encode("0123456789abcdef:bw", enc, sizeof(enc)) && !strcmp(enc, "0123456789abcdef%3Abw"));
    CHECK(wl_url_encode("手动", enc, sizeof(enc)) && !strcmp(enc, "%E6%89%8B%E5%8A%A8"));
    CHECK(wl_url_encode("a b&c=d", enc, sizeof(enc)) && !strcmp(enc, "a%20b%26c%3Dd"));
    CHECK(wl_url_encode("", enc, 1) && enc[0] == 0);
    CHECK(!wl_url_encode("abc", enc, 3) && wl_url_encode("abc", enc, 4));
    CHECK(!wl_url_encode("%", enc, 3) && wl_url_encode("%", enc, 4));

    wl_report_t r = {.shown = "0123456789abcdef:bw", .dirty = true, .force_manual = true, .bat = 87, .mv = 4012,
                     .chg = 1, .usb = 0, .fw = "0.2.0-s3", .rssi = -55, .awake_ms = 4321, .wake = "key",
                     .reset = "poweron", .fail = "next-conn"};
    CHECK(wl_next_query(out, sizeof(out), &r));
    CHECK(!strcmp(out, "mode=bw&partial=0&shown=0123456789abcdef%3Abw&dirty=1&bat=87&mv=4012&chg=1&usb=0"
                       "&fw=0.2.0-s3&rssi=-55&awake_ms=4321&wake=key&reset=poweron&fail=next-conn"
                       "&force=%E6%89%8B%E5%8A%A8"));
    /* 读不到电量、没有失败、不是短按：这些字段不报；shown 为空也照样带上（服务端当作开机，全刷） */
    r = (wl_report_t){.shown = "", .bat = -1, .mv = 0, .chg = -1, .usb = -1, .fw = "0.2.0-s3", .rssi = -60,
                      .awake_ms = 0, .wake = "alarm", .reset = "poweron", .fail = ""};
    CHECK(wl_next_query(out, sizeof(out), &r));
    CHECK(!strcmp(out, "mode=bw&partial=0&shown=&dirty=0&fw=0.2.0-s3&rssi=-60&awake_ms=0&wake=alarm&reset=poweron"));
    r.partial = true;   /* 局刷开着：报 partial=1，别的不变 */
    CHECK(wl_next_query(out, sizeof(out), &r));
    CHECK(!strcmp(out, "mode=bw&partial=1&shown=&dirty=0&fw=0.2.0-s3&rssi=-60&awake_ms=0&wake=alarm&reset=poweron"));
    r.partial = false;
    r.fail = "cap:next";   /* 失败步骤里的冒号要编码 */
    CHECK(wl_next_query(out, sizeof(out), &r) && strstr(out, "&fail=cap%3Anext"));
    /* 放不下就报失败，不截一半发出去 */
    size_t need = strlen(out) + 1;
    CHECK(!wl_next_query(out, need - 1, &r) && out[0] == 0);
    CHECK(wl_next_query(out, need, &r));

    /* hist：空串不报；有就原样接在 force 前面（只有字母数字、'-'、'.'，编码后不变） */
    r = (wl_report_t){.shown = "", .bat = -1, .chg = -1, .usb = -1, .fw = "0.2.1-s3", .rssi = -60, .wake = "key",
                      .reset = "poweron", .fail = "", .hist = "", .force_manual = true};
    CHECK(wl_next_query(out, sizeof(out), &r) && !strstr(out, "hist="));
    r.hist = "0712a-none-4.0715k-wifi-11";
    CHECK(wl_next_query(out, sizeof(out), &r) &&
          strstr(out, "&reset=poweron&hist=0712a-none-4.0715k-wifi-11&force=%E6%89%8B%E5%8A%A8"));

    /* 最坏情况：8 条最长的条目塞满 127 个字符、最长的 fail 和 fw、force、rssi=-100、reset=brownout，
     * 查询串放得进 main.c 的 q，再加上最长的服务端地址（100 个字符）和 "/api/v1/eink/next?" 放得进 url */
    char hist[WL_HIST_CAP] = "";
    for (int i = 0; i < 8; i++) wl_hist_add(hist, sizeof(hist), "2359L-paste-255");
    CHECK(strlen(hist) == WL_HIST_CAP - 1);
    char q[WL_QUERY_CAP], url[WL_URL_CAP], server[101];
    memset(server, 'h', 100);
    server[100] = 0;
    r = (wl_report_t){.shown = "0123456789abcdef:bw", .dirty = true, .partial = true, .force_manual = true, .bat = 100,
                      .mv = 4200, .chg = 1, .usb = 1, .fw = "0123456789012345678901234567890", .rssi = -100,
                      .awake_ms = 4294967295u, .wake = "other", .reset = "brownout",
                      .fail = "brownout:abcdefghijklmn", .hist = hist, .climate = true, .tc = -450, .rh = 100};
    CHECK(strlen(r.fw) == 31 && strlen(r.fail) == 23);   /* esp_app_desc 的版本最多 31 个字符；nvs 里 fail 最多 23 个 */
    CHECK(wl_next_query(q, sizeof(q), &r));
    CHECK(strstr(q, hist) && strstr(q, "&fail=brownout%3Aabcdefghijklmn&hist=") && strstr(q, "&force="));
    CHECK(strstr(q, "&tc=-450&rh=100"));
    int w = snprintf(url, sizeof(url), "%s/api/v1/eink/next?%s", server, q);
    CHECK(w > 0 && w < (int)sizeof(url));
    printf("worst query %zu/%d bytes, url %d/%d bytes\n", strlen(q) + 1, WL_QUERY_CAP, w + 1, WL_URL_CAP);
}

static void test_shtc3(void)
{
    /* CRC：数据手册的例子 0xBEEF → 0x92 */
    CHECK(wl_crc8_sensirion((const uint8_t[]){0xBE, 0xEF}, 2) == 0x92);
    int tc = 1, rh = 1;
    /* 温度原始值 0x6666 → 25.0℃，湿度 0x8000 → 50% */
    uint8_t ok[6] = {0x66, 0x66, 0x93, 0x80, 0x00, 0xA2};
    CHECK(wl_shtc3_parse(ok, &tc, &rh) && tc == 250 && rh == 50);
    /* 量程两头：0 → -45.0℃、0%；0xFFFF → 130.0℃（服务端只收到 125℃）、100% */
    uint8_t lo[6] = {0x00, 0x00, 0x81, 0x00, 0x00, 0x81}, hi[6] = {0xFF, 0xFF, 0xAC, 0xFF, 0xFF, 0xAC};
    CHECK(wl_shtc3_parse(lo, &tc, &rh) && tc == -450 && rh == 0);
    CHECK(wl_shtc3_parse(hi, &tc, &rh) && tc == 1300 && rh == 100);
    /* 任何一个 CRC 不对都算没读到，读数不动 */
    tc = rh = 7;
    for (int i = 0; i < 6; i++) {
        uint8_t bad[6];
        memcpy(bad, ok, 6);
        bad[i] ^= 0x01;
        CHECK(!wl_shtc3_parse(bad, &tc, &rh) && tc == 7 && rh == 7);
    }
    /* 上报：读到了才报 tc、rh，接在最后 */
    char out[WL_QUERY_CAP];
    wl_report_t r = {.shown = "", .bat = -1, .chg = -1, .usb = -1, .fw = "0.2.3-s3", .rssi = -60, .wake = "alarm",
                     .reset = "poweron", .fail = "", .hist = ""};
    CHECK(wl_next_query(out, sizeof(out), &r) && !strstr(out, "tc=") && !strstr(out, "rh="));
    r.climate = true;
    r.tc = -53;
    r.rh = 72;
    CHECK(wl_next_query(out, sizeof(out), &r) && strstr(out, "&reset=poweron&tc=-53&rh=72") &&
          out[strlen(out) - 1] == '2');
}

static void test_hist(void)
{
    char h[WL_HIST_CAP] = "";
    wl_hist_add(h, sizeof(h), "0712a-none-4");
    CHECK(!strcmp(h, "0712a-none-4"));
    wl_hist_add(h, sizeof(h), "0715k-wifi-11");   /* 旧的在前，'.' 隔开 */
    CHECK(!strcmp(h, "0712a-none-4.0715k-wifi-11"));
    wl_hist_add(h, sizeof(h), "0716o-cap:next.x y-27");   /* 字母数字和 '-' 以外的都换成 '-' */
    CHECK(!strcmp(h, "0712a-none-4.0715k-wifi-11.0716o-cap-next-x-y-27"));
    wl_hist_add(h, sizeof(h), "");   /* 空条目不加 */
    wl_hist_add(h, sizeof(h), NULL);
    CHECK(!strcmp(h, "0712a-none-4.0715k-wifi-11.0716o-cap-next-x-y-27"));

    /* 满了：从前面整条丢掉最旧的，永远不留半条 */
    h[0] = 0;
    char item[24];
    for (int i = 0; i < 9; i++) {
        snprintf(item, sizeof(item), "%02d59L-paste-255", i);
        wl_hist_add(h, sizeof(h), item);
        CHECK(strlen(h) == (size_t)(i < 8 ? 16 * (i + 1) - 1 : 127));
    }
    CHECK(!strncmp(h, "0159L-paste-255.", 16) && !strcmp(h + 112, "0859L-paste-255"));   /* 第 0 条丢了，1–8 条按顺序 */
    wl_hist_add(h, sizeof(h), "0900a-none-4");   /* 短的一条：丢最旧的一条就够了 */
    CHECK(!strncmp(h, "0259L-paste-255.", 16) && strlen(h) == 7 * 16 + 12);
    CHECK(!strcmp(h + strlen(h) - 13, ".0900a-none-4"));
    for (const char *p = h; *p; p++) CHECK((*p >= '0' && *p <= '9') || (*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') ||
                                           *p == '-' || *p == '.');

    /* 一次要丢好几条 */
    char s[20] = "aaaa.bbbb.cccc";
    wl_hist_add(s, sizeof(s), "dddddddd");
    CHECK(!strcmp(s, "bbbb.cccc.dddddddd"));
    wl_hist_add(s, sizeof(s), "eeeeeeeeeeeeeeee");   /* 16 个字符：前面的全丢 */
    CHECK(!strcmp(s, "eeeeeeeeeeeeeeee"));
    wl_hist_add(s, sizeof(s), "fffffffffffffffffff");   /* 正好 cap-1 个字符 */
    CHECK(!strcmp(s, "fffffffffffffffffff"));
    strcpy(s, "aaaa.bbbb");   /* 旧记录 + '.' + 条目正好 cap 个字符：差一个字节放不下，丢最旧的（结尾的 0 不能写到 s[20]） */
    wl_hist_add(s, sizeof(s), "cccccccccc");
    CHECK(!strcmp(s, "bbbb.cccccccccc"));
    wl_hist_add(s, sizeof(s), "dddddddddddddddddddd");   /* 单条正好 cap 个字符：只留前 19 个 */
    CHECK(!strcmp(s, "ddddddddddddddddddd"));
    wl_hist_add(s, sizeof(s), "ggggggggggggggggggggggg");   /* 单条就放不下（实际不会发生）：只留前 19 个字符 */
    CHECK(!strcmp(s, "ggggggggggggggggggg"));
    memset(s, 'x', sizeof(s));   /* 没有结尾的 0：当作空的 */
    wl_hist_add(s, sizeof(s), "1200a-none-3");
    CHECK(!strcmp(s, "1200a-none-3"));
}

static void test_state(void)
{
    wl_state_t s = {.dirty = true, .bar = true, .failing = true, .first_fail = 851234567LL, .awake_ms = 7123,
                    .fail = "brownout:bin", .channel = 11, .bssid = {1, 2, 3, 4, 5, 6}}, t;
    uint8_t b[WL_STATE_BYTES];
    wl_state_pack(&s, b);
    CHECK(wl_state_unpack(b, sizeof(b), &t));
    CHECK(t.dirty && t.bar && t.failing && t.first_fail == s.first_fail && t.awake_ms == 7123 && !strcmp(t.fail, s.fail) &&
          t.channel == 11 && !memcmp(t.bssid, s.bssid, 6));
    /* 失败步骤太长：截成 23 个字符，仍以 0 结尾 */
    memset(s.fail, 'x', sizeof(s.fail));
    wl_state_pack(&s, b);
    CHECK(wl_state_unpack(b, sizeof(b), &t) && strlen(t.fail) == 23);
    /* 任何一个字节坏了、长度不对、版本不对：当作什么都没记 */
    for (int i = 0; i < WL_STATE_BYTES; i++) {
        uint8_t c[WL_STATE_BYTES];
        memcpy(c, b, sizeof(c));
        c[i] ^= 0x10;
        CHECK(!wl_state_unpack(c, sizeof(c), &t) && !t.dirty && !t.failing && t.fail[0] == 0);
    }
    CHECK(!wl_state_unpack(b, sizeof(b) - 1, &t));
    CHECK(!wl_state_unpack(NULL, 0, &t));
    s = (wl_state_t){0};
    wl_state_pack(&s, b);
    CHECK(wl_state_unpack(b, sizeof(b), &t) && !t.dirty && !t.bar && !t.failing && t.channel == 0);   /* 旧版存的 bit2 是 0：bar=0 */
    /* dirty 和 bar 各管各的：局刷版刷屏没收尾时 dirty=1，但底条没贴过，断网满 60 分钟照样贴 */
    s = (wl_state_t){.dirty = true};
    wl_state_pack(&s, b);
    CHECK(wl_state_unpack(b, sizeof(b), &t) && t.dirty && !t.bar);
    s = (wl_state_t){.bar = true};
    wl_state_pack(&s, b);
    CHECK(wl_state_unpack(b, sizeof(b), &t) && !t.dirty && t.bar);
    CHECK(wl_median3(87, -1, 86) == 86 && wl_median3(1, 2, 3) == 2 && wl_median3(3, 3, 1) == 3 &&
          wl_median3(5, 1, 9) == 5);
    CHECK(wl_crc32(0, "123456789", 9) == 0xCBF43926u);   /* 标准 CRC32 的检验值 */
}

/* ---- 用一块内存当 Flash：擦成 0xFF，写只能把 1 变 0（和 NOR Flash 一样），可以"写到第 N 个字节时断电" ---- */
#define FLASH_SIZE 0x20000
static struct {
    uint8_t mem[FLASH_SIZE];
    long budget;   /* 还能写多少字节，-1 = 不限 */
    int erases, writes;
} fl;

static int f_read(void *ctx, uint32_t off, void *buf, size_t len)
{
    if (off + len > FLASH_SIZE) return -1;
    memcpy(buf, fl.mem + off, len);
    return 0;
}

static int f_erase(void *ctx, uint32_t off, size_t len)
{
    CHECK(off % 4096 == 0 && len % 4096 == 0 && off + len <= FLASH_SIZE);
    if (fl.budget == 0) return -1;
    memset(fl.mem + off, 0xFF, len);
    fl.erases++;
    return 0;
}

static int f_write(void *ctx, uint32_t off, const void *buf, size_t len)
{
    const uint8_t *p = buf;
    CHECK(off + len <= FLASH_SIZE);
    fl.writes++;
    for (size_t i = 0; i < len; i++) {
        if (fl.budget == 0) return -1;   /* 断电：后面的字节没写进去 */
        if (fl.budget > 0) fl.budget--;
        CHECK((fl.mem[off + i] & p[i]) == p[i]);   /* 没擦过就写会写坏：说明没先擦 */
        fl.mem[off + i] &= p[i];
    }
    return 0;
}

static const ss_flash_t F = {f_read, f_erase, f_write, NULL};
/* 和 main.c 里 screen 分区的分法一样：两个 48KB 的图槽，四个 8KB 的底条槽 */
static const ss_ring_t IMG = {0, 0xC000, 2, WL_EPD_BYTES};
static const ss_ring_t BAR = {0x18000, 0x2000, 4, WL_BAR_BYTES};

static void fill(uint8_t *b, size_t n, int seed)
{
    for (size_t i = 0; i < n; i++) b[i] = (uint8_t)(seed * 31 + i * 7);
}

static void test_slots(void)
{
    static uint8_t a[WL_EPD_BYTES], got[WL_EPD_BYTES];
    char meta[SS_META + 1];
    memset(fl.mem, 0xFF, sizeof(fl.mem));
    fl.budget = -1;
    CHECK(!ss_load(&F, &IMG, got, meta));   /* 新板子：没有记录，报 shown 为空 */
    CHECK(!ss_load(&F, &BAR, got, meta));
    memset(fl.mem, 0x00, sizeof(fl.mem));   /* 全 0 也不能当成记录 */
    CHECK(!ss_load(&F, &IMG, got, meta));
    memset(fl.mem, 0xFF, sizeof(fl.mem));

    /* 存 1..5 份：每次读出来都是最新那份，两个槽轮流写 */
    int last_slot = -1;
    for (int k = 1; k <= 5; k++) {
        char m[17];
        snprintf(m, sizeof(m), "%016x", k);
        fill(a, sizeof(a), k);
        CHECK(ss_save(&F, &IMG, a, m));
        CHECK(ss_load(&F, &IMG, got, meta) && !memcmp(got, a, sizeof(a)) && !strcmp(meta, m));
        uint32_t s0 = fl.mem[4] | fl.mem[5] << 8, s1 = fl.mem[0xC004] | fl.mem[0xC005] << 8;
        if (fl.mem[0] == 0xFF) s0 = 0;
        if (fl.mem[0xC000] == 0xFF) s1 = 0;
        int slot = s0 > s1 ? 0 : 1;
        CHECK(slot != last_slot);
        last_slot = slot;
    }
    /* 底条和图互不影响；四个槽轮着写，每个槽都用到 */
    for (int k = 1; k <= 8; k++) {
        fill(a, WL_BAR_BYTES, 100 + k);
        CHECK(ss_save(&F, &BAR, a, NULL));
        CHECK(ss_load(&F, &BAR, got, meta) && !memcmp(got, a, WL_BAR_BYTES) && meta[0] == 0);
    }
    for (int i = 0; i < 4; i++) CHECK(fl.mem[0x18000 + i * 0x2000] != 0xFF);
    fill(a, sizeof(a), 5);
    CHECK(ss_load(&F, &IMG, got, meta) && !memcmp(got, a, sizeof(a)) && !strcmp(meta, "0000000000000005"));

    /* 写到一半断电：在每个位置断一次（擦完、写正文中间、写头中间、标记前），读出来的都是上一份完整的 */
    uint8_t snapshot[FLASH_SIZE];
    memcpy(snapshot, fl.mem, sizeof(snapshot));
    long cuts[] = {0, 1, 100, 24000, WL_EPD_BYTES - 1, WL_EPD_BYTES, WL_EPD_BYTES + 10, WL_EPD_BYTES + 27,
                   WL_EPD_BYTES + 28, WL_EPD_BYTES + 31};
    for (size_t i = 0; i < sizeof(cuts) / sizeof(*cuts); i++) {
        memcpy(fl.mem, snapshot, sizeof(snapshot));
        fl.budget = cuts[i];
        fill(a, sizeof(a), 6);
        CHECK(!ss_save(&F, &IMG, a, "0000000000000006"));
        fl.budget = -1;
        fill(a, sizeof(a), 5);
        CHECK(ss_load(&F, &IMG, got, meta) && !memcmp(got, a, sizeof(a)) && !strcmp(meta, "0000000000000005"));
        /* 断电后再存一次：好的那份不能被覆盖，新的存得进去 */
        fill(a, sizeof(a), 7);
        CHECK(ss_save(&F, &IMG, a, "0000000000000007"));
        CHECK(ss_load(&F, &IMG, got, meta) && !memcmp(got, a, sizeof(a)) && !strcmp(meta, "0000000000000007"));
    }
    fl.budget = -1;
    memcpy(fl.mem, snapshot, sizeof(snapshot));
    CHECK(ss_save(&F, &IMG, a, "0000000000000032"));

    /* 最新那份的正文坏了一个字节（Flash 出错）：退回上一份；两份都坏：没有记录 */
    int newest = (fl.mem[4] | fl.mem[5] << 8) > (fl.mem[0xC004] | fl.mem[0xC005] << 8) ? 0 : 1;
    fl.mem[newest * 0xC000 + SS_HEADER + 1234] ^= 1;
    fill(a, sizeof(a), 5);
    CHECK(ss_load(&F, &IMG, got, meta) && !memcmp(got, a, sizeof(a)));
    /* 坏的那份是下一个要写的：存新的时写进坏槽，不覆盖好的 */
    fill(a, sizeof(a), 8);
    CHECK(ss_save(&F, &IMG, a, "0000000000000008"));
    CHECK(ss_load(&F, &IMG, got, meta) && !memcmp(got, a, sizeof(a)));
    fl.mem[0 * 0xC000 + SS_HEADER + 1] ^= 1;
    fl.mem[1 * 0xC000 + SS_HEADER + 1] ^= 1;
    CHECK(!ss_load(&F, &IMG, got, meta));
    /* 头里的附注或编号被改：校验码也盖住它们 */
    memset(fl.mem, 0xFF, sizeof(fl.mem));
    CHECK(ss_save(&F, &IMG, a, "0000000000000009"));
    int slot = fl.mem[0] != 0xFF ? 0 : 1;
    fl.mem[slot * 0xC000 + 16] ^= 1;
    CHECK(!ss_load(&F, &IMG, got, meta));
    /* 槽放不下正文：拒绝 */
    ss_ring_t tiny = {0, 0x1000, 2, WL_BAR_BYTES};
    CHECK(!ss_save(&F, &tiny, a, NULL));
}

int main(void)
{
    test_time();
    test_reply_and_alarm();
    test_backoff();
    test_low_battery();
    test_paste();
    test_partial();
    test_wake();
    test_query();
    test_shtc3();
    test_hist();
    test_state();
    test_slots();
    printf("wake checks=%d\n", checks);
    return 0;
}

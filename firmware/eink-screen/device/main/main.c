/* 阶段 3：完整的醒来循环（局刷见下面“阶段 4”）。
 * 每次醒来都是一次开机：时钟芯片的闹钟到点（或有人按 PWR）→ 电源芯片开机 → 做完下面这些 → 设好下次闹钟 → 整机关电。
 *   1. 先读、后关：时钟芯片的闹钟标志读完就关闹钟（醒着时不留闹钟）；电源芯片重设参数后读按键中断；
 *      判断怎么醒的（闹钟 / 短按 / 按住 / 其他）。
 *   2. 按住（开机约 2 秒还按着）：取消闹钟，把 Flash 里的底条贴到原画面上全刷，屏进深睡，等 2 秒，关机。不联网。
 *   3. 其他：连 Wi-Fi（记住信道和路由器，下次快连）→ 问 /api/v1/eink/next（0.2.5 起，带上报字段；短按带 force=手动）
 *      → 要刷就拉回答里的 bin → 每次都拉回答里的 bar（底条）→ 关 Wi-Fi → 全刷 → 图、编号、底条存进 Flash 的图槽。
 *      用 server_time 校时钟芯片，next_at 设成闹钟。
 *   4. 失败：屏幕不动，按退避表定下次（第一次失败后第 5、15、30、60 分钟，之后每 60 分钟）；
 *      到第 60 分钟那次还失败，把底条贴上，dirty=1 记下，恢复后带着去问，服务端会让它全刷擦掉。
 *      有人按了 PWR 却没问到（0.2.15）：不等 60 分钟，这次就贴底条，让人知道没更新上。
 *   5. 看门狗盯住每一步；整次醒来最多 27 秒，到点不管卡在哪都收尾关机（正在全刷就等它刷完），卡在哪一步下次上报。
 *      看门狗或崩溃重启后，那一次不再联网，直接按失败退避。
 * 阶段 4 的局刷（Kconfig 的 EINK_PARTIAL，默认关；关着时上面这些一点没变）：
 *   - 问的时候报 partial=1。服务端答 partial 时，把图槽里的上一屏（屏上现在那张）写进屏的显存，再用驱动的局刷整屏换成新图；
 *     服务端局刷 5 次后会答 full，照旧全刷。
 *   - 贴底条（失败满 60 分钟、按住收起）时只局刷底条那一块。
 *   - 屏上不确定就是图槽里那张（读不出来、编号不对、dirty=1）时退回全刷。
 *   - 刷之前先记 dirty=1，新图存进图槽才清零：中途断电或存图失败，下次服务端会全刷，不会拿错的旧图去局刷。
 * 不碰硬件的判断都在 wake_logic.c、slot_store.c，有电脑上的单元测试（tests/native/wake_test.c）。
 * 接口以 docs/specs/eink-screens.md 的设备接口为准，样例在 internal/eink/testdata/device/。日志里不打印 Wi-Fi 名称、密码和令牌。 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "DEV_Config.h"
#include "EPD_3in97.h"
#include "EPD_3in97_extra.h"
#include "axp.h"
#include "driver/gpio.h"
#include "esp_app_desc.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_partition.h"
#include "esp_rom_sys.h"
#include "esp_sleep.h"
#include "esp_system.h"
#include "esp_task_wdt.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "link_wait.h"
#include "net.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "pcf.h"
#include "protocol.h"
#include "shtc3.h"
#include "slot_store.h"
#include "wake_logic.h"

#ifdef CONFIG_EINK_USB_BENCH
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#endif

static const char *TAG = "device";

/* PWR 键检测：GPIO1 经三极管 T1 看 PWR 那条线，按下时读高电平；GPIO45 经二极管 D8 只接时钟中断，闹钟拉低时读 0。
 * 两条都是按原理图网表推的【推断】，开机日志里打出原始电平，真机核对。 */
#define KEY_GPIO 1
#define KEY_DOWN_LEVEL 1
#define RTC_INT_GPIO 45

#define CAP_MS 27000       /* 醒着的硬上限：到点收尾关机（开机到这里约 0.3 秒，收尾约 0.5 秒，30 秒内一定关） */
#define NET_END_MS 20000   /* 联网最晚到这一刻；后面留给全刷约 5.4 秒 + 等 2 秒 + 存 Flash */
#define WIFI_MS 10000

#ifdef CONFIG_EINK_PARTIAL
#define PARTIAL_ON true    /* 局刷开关（menuconfig →"墨水屏"），关着时局刷的代码都不会走到 */
#else
#define PARTIAL_ON false
#endif

typedef struct {
    char ssid[33];
    char pass[65];
    char server[101];
    char token[65];
} cfg_t;

static wl_state_t s_st;          /* nvs 里的小状态：dirty、失败退避、上次醒着多久、上次失败在哪、上次的路由器 */
static wl_wake_t s_wake;
static bool s_stowing;
static bool s_wdt;              /* 主任务已交给看门狗盯着 */
static TaskHandle_t s_main;
static SemaphoreHandle_t s_finish;
static uint8_t *s_img, *s_bar;
static bool s_epd_init, s_epd_on;
static volatile bool s_drawing;  /* 正在刷屏：27 秒到点时等它刷完再收尾 */
static volatile bool s_finishing;   /* 主流程已在收尾：27 秒到点时不再记一次失败，等它关机 */
static int64_t s_epd_sleep_ms;
static int64_t s_cycle_start_ms;

/* 卡在哪一步：放在 RTC 内存里，看门狗或崩溃重启后还在（整机断电后就没了，所以有校验字），下一次上报 */
#define TRACE_MAGIC 0x53335452u
static RTC_NOINIT_ATTR struct {
    uint32_t magic;
    char step[12];
} s_trace;

/* 最近几次醒来（hist，规则见 wake_logic.h）：存在 nvs 的 state/hist，整机关电也还在，每次上报给服务端。
 * 这次的条目 = 开头（HHMM + 怎么醒：a 闹钟、k 短按、L 按住、o 其他）+ "-" + 走到哪：
 *   - 没收尾时，走到哪 = step() 记的步骤名（存 nvs 的那一刻）：开机就存一次（nvs），刷屏前各存一次（draw、paste）；
 *   - 收尾时，走到哪 = 这次的结果，再接 "-" 和醒了几秒：
 *     失败就是失败原因（note_fail 的 why，如 wifi、next-conn、bin-http、cap-next），
 *     问完服务端就是这次做了什么（none 没刷、full 全刷、part 局刷；有小毛病时换成 bar-http、draw、save），
 *     低电量是 lowbat（阶段 4）；
 *     都没有就是收尾前最后一步（收起是 paste，没有底条时是 stow）。
 * 例：0712a-none-4 闹钟醒、没刷、4 秒；0715k-wifi-11 短按、Wi-Fi 失败；0716L-paste 收起刷底条时被切电（按过 10 秒，0.2.14 及以前 6 秒）。 */
static char s_hist[WL_HIST_CAP];   /* 这次之前的记录（开机时从 nvs 读出来的），上报的就是它 */
static char s_head[8];             /* 这次条目的开头，如 0712a；空 = 还没定（这之前不写 hist） */
static char s_end[24];             /* 这次的结果，见上面 */
static int s_secs;                 /* 醒了几秒，收尾时才填；0 = 还没收尾 */

static int64_t ms(void)
{
    return esp_timer_get_time() / 1000;
}

static void step(const char *name)
{
    strlcpy(s_trace.step, name, sizeof(s_trace.step));
    s_trace.magic = TRACE_MAGIC;
    if (s_wdt && xTaskGetCurrentTaskHandle() == s_main) esp_task_wdt_reset();
    ESP_LOGI(TAG, "[%lld ms] %s", ms(), name);
}

static const char *reset_name(void)
{
    switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "poweron";
    case ESP_RST_SW: return "sw";
    case ESP_RST_PANIC: return "panic";
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT: return "wdt";
    case ESP_RST_BROWNOUT: return "brownout";
    case ESP_RST_DEEPSLEEP: return "deepsleep";
    case ESP_RST_USB: return "usb";
    default: return "other";
    }
}

/* ---- 配置和小状态（nvs） ---- */

static bool get_str(nvs_handle_t h, const char *key, char *out, size_t cap)
{
    size_t n = cap;
    return nvs_get_str(h, key, out, &n) == ESP_OK && out[0];
}

static bool load_cfg(cfg_t *c)
{
    nvs_handle_t h;
    if (nvs_open("cfg", NVS_READONLY, &h) != ESP_OK) {
        return false;
    }
    bool ok = get_str(h, "ssid", c->ssid, sizeof(c->ssid)) && get_str(h, "pass", c->pass, sizeof(c->pass)) &&
              get_str(h, "server", c->server, sizeof(c->server)) && get_str(h, "token", c->token, sizeof(c->token));
    nvs_close(h);
    return ok;
}

static void load_state(void)
{
    uint8_t b[WL_STATE_BYTES];
    size_t n = sizeof(b);
    nvs_handle_t h;
    bool ok = false;
    if (nvs_open("state", NVS_READONLY, &h) == ESP_OK) {
        ok = nvs_get_blob(h, "wake", b, &n) == ESP_OK && wl_state_unpack(b, n, &s_st);
        if (!get_str(h, "hist", s_hist, sizeof(s_hist))) s_hist[0] = '\0';   /* 读不出来（旧版没写过）当空的 */
        nvs_close(h);
    }
    if (!ok) {
        memset(&s_st, 0, sizeof(s_st));
        s_st.dirty = true;   /* 不知道屏上干不干净（比如贴着底条时重跑了 provision.py）：按脏的算，下次全刷一次 */
        ESP_LOGI(TAG, "nvs 里没有上次的状态（第一次跑这一版，或刚写过配置），按 dirty=1 处理，下次全刷一次");
    }
}

/* 小状态和 hist 一起存（同一次 commit）：hist = 这次之前的记录 + 这次条目现在的样子 */
static void save_state(void)
{
    uint8_t b[WL_STATE_BYTES];
    wl_state_pack(&s_st, b);
    char hist[WL_HIST_CAP], item[48];
    strlcpy(hist, s_hist, sizeof(hist));
    if (s_head[0]) {
        if (s_secs) snprintf(item, sizeof(item), "%s-%s-%d", s_head, s_end, s_secs);
        else snprintf(item, sizeof(item), "%s-%s", s_head, s_trace.step);
        wl_hist_add(hist, sizeof(hist), item);
    }
    nvs_handle_t h;
    esp_err_t e = nvs_open("state", NVS_READWRITE, &h);
    if (e == ESP_OK) {
        e = nvs_set_blob(h, "wake", b, sizeof(b));
        if (e == ESP_OK) e = nvs_set_str(h, "hist", hist);
        if (e == ESP_OK) e = nvs_commit(h);
        nvs_close(h);
    }
    if (e != ESP_OK) ESP_LOGW(TAG, "保存状态失败：%s", esp_err_to_name(e));
}

/* ---- 图槽（screen 分区，见 partitions.csv）：两个 48KB 的图槽 + 四个 8KB 的底条槽，各自轮流写 ---- */

static const esp_partition_t *s_part;

static int p_read(void *c, uint32_t off, void *buf, size_t len)
{
    return s_part ? esp_partition_read(s_part, off, buf, len) : -1;
}

static int p_erase(void *c, uint32_t off, size_t len)
{
    return s_part ? esp_partition_erase_range(s_part, off, len) : -1;
}

static int p_write(void *c, uint32_t off, const void *buf, size_t len)
{
    return s_part ? esp_partition_write(s_part, off, buf, len) : -1;
}

static const ss_flash_t FLASH = {p_read, p_erase, p_write, NULL};
static const ss_ring_t IMG_RING = {0x0, 0xC000, 2, WL_EPD_BYTES};
static const ss_ring_t BAR_RING = {0x18000, 0x2000, 4, WL_BAR_BYTES};

/* ---- 时钟芯片 ---- */

static wl_secs_t s_now_base;   /* 上次从时钟芯片读到（或写进去）的时间，I2C 读不出来时往后推 */
static int64_t s_now_ms;

static void tm_of(wl_secs_t t, struct tm *out)
{
    memset(out, 0, sizeof(*out));
    int y, mo;
    wl_split(t, &y, &mo, &out->tm_mday, &out->tm_hour, &out->tm_min, &out->tm_sec);
    out->tm_year = y - 1900;
    out->tm_mon = mo - 1;
}

static void set_clock(wl_secs_t t)
{
    struct tm tm;
    tm_of(t, &tm);
    if (pcf_set_time(&tm) == ESP_OK) {
        s_now_base = t;
        s_now_ms = ms();
    }
}

static wl_secs_t rtc_now(void)
{
    struct tm t;
    if (pcf_get_time(&t) != ESP_OK) {
        return s_now_base + (ms() - s_now_ms) / 1000;
    }
    int y = t.tm_year + 1900, mo = t.tm_mon + 1;
    if (!wl_valid_time(y, mo, t.tm_mday, t.tm_hour, t.tm_min, t.tm_sec)) {
        /* 时钟芯片断过电，时间是乱的：先设成 2000-01-01，退避和闹钟照样按它自己的钟走，联网成功后再校准 */
        ESP_LOGW(TAG, "时钟芯片的时间不对，先设成 2000-01-01 00:00:00");
        set_clock(0);
        return 0;
    }
    s_now_base = wl_secs(y, mo, t.tm_mday, t.tm_hour, t.tm_min, t.tm_sec);
    s_now_ms = ms();
    return s_now_base;
}

static void log_time(const char *what, wl_secs_t t)
{
    int y, mo, d, h, mi, s;
    wl_split(t, &y, &mo, &d, &h, &mi, &s);
    ESP_LOGI(TAG, "%s %04d-%02d-%02d %02d:%02d:%02d", what, y, mo, d, h, mi, s);
}

/* ---- 屏幕 ---- */

/* 刷屏，然后让屏进深睡。断屏幕的电要等进深睡满 2 秒（epd_off），中间可以先存 Flash。
 * old 为空：全刷整图 img。
 * old 不为空：局刷。屏每次醒来都断过电，显存是空的，所以先把屏上现在那张图 old 写进屏的两块显存（不刷新），
 * 再用驱动的 EPD_3IN97_Display_Partial 只刷 r 这一块；img 是这一块的图，按这一块的宽度一行行排（整屏局刷时就是整图）。 */
static bool draw(const uint8_t *old, const uint8_t *img, wl_rect_t r)
{
    if (axp_epd_power(true) != ESP_OK) {
        ESP_LOGW(TAG, "屏幕供电打不开，这次不刷");
        return false;
    }
    s_epd_on = true;
    s_drawing = true;
    if (!s_epd_init) {
        DEV_Module_Init();
        s_epd_init = true;
    }
    int64_t t = ms();
    EPD_3IN97_Init();
    if (old) {
        EPD_3IN97_Load_Base(old);
        int64_t t2 = ms();
        EPD_3IN97_Display_Partial(img, r.x0, r.y0, r.x1, r.y1);
        ESP_LOGI(TAG, "局刷 x %d–%d、y %d–%d（送 %u 字节）：初始化加写旧图 %lld ms，局刷 %lld ms", r.x0, r.x1 - 1,
                 r.y0, r.y1 - 1, (unsigned)wl_partial_bytes(r), t2 - t, ms() - t2);
    } else {
        EPD_3IN97_Display_Base(img);
    }
    EPD_3IN97_Sleep();
    s_epd_sleep_ms = ms();
    s_drawing = false;
    ESP_LOGI(TAG, "%s完成：%lld ms（含初始化）", old ? "局刷" : "全刷", s_epd_sleep_ms - t);
    return true;
}

static void epd_off(void)
{
    int64_t left = s_epd_sleep_ms + 2000 - ms();   /* 进深睡后至少等 2 秒再断屏幕的电（官方示例的注释） */
    if (left > 0) vTaskDelay(pdMS_TO_TICKS(left));
    axp_epd_power(false);
    s_epd_on = false;
}

/* 把 Flash 里的底条贴到原画面上。局刷开着、屏上就是图槽里那张图时，只局刷底条那一块；否则贴进整图、整屏全刷 */
static bool paste_bar(void)
{
    char meta[SS_META + 1];
    bool slot_ok = ss_load(&FLASH, &IMG_RING, s_img, meta);
    if (!slot_ok) {
        ESP_LOGW(TAG, "Flash 里没有上一屏，底条贴在白底上");
        memset(s_img, 0xFF, WL_EPD_BYTES);
    }
    bool part = wl_use_partial(PARTIAL_ON, true, slot_ok && device_valid_hash(meta), s_st.dirty);
    if (!part) wl_paste_bar(s_img, s_bar);
    step("paste");
    s_st.dirty = true;   /* 屏上是设备自己画的：恢复后带 dirty=1 去问，服务端让它全刷擦掉 */
    s_st.bar = true;     /* 失败期间只贴一次 */
    save_state();        /* 刷之前就存进 nvs：全刷要几秒，中途被切电（按住超过 10 秒、电池欠压）也不丢 */
    return part ? draw(s_img, s_bar, WL_BAR_RECT) : draw(NULL, s_img, WL_FULL_RECT);
}

/* ---- 收尾：设闹钟、存状态、关机 ---- */

static bool key_down(void)
{
    return gpio_get_level(KEY_GPIO) == KEY_DOWN_LEVEL;
}

/* 不整机关电，改用 ESP32 深睡：调试开关打开且插着 USB 时，或者电源芯片没关掉、闹钟没设上时。
 * 时钟芯片的闹钟关掉，免得它到点一直拉着 PWR 线，被电源芯片当成长按关机；到点由 ESP32 自己的定时器叫醒。 */
static void deep_sleep(wl_secs_t secs)
{
    pcf_disable_alarm();
    if (secs > 0) {
        esp_sleep_enable_timer_wakeup((uint64_t)secs * 1000000ULL);
    }
    if (!key_down()) {
        esp_sleep_enable_ext0_wakeup(KEY_GPIO, KEY_DOWN_LEVEL);   /* 按 PWR 也能叫醒 */
    }
    ESP_LOGI(TAG, "深睡，%lld 秒后醒", (long long)secs);
    esp_deep_sleep_start();
}

/* 只收一次尾：主流程和 27 秒上限谁先到谁做，另一个停在这里等断电 */
static void finish(bool alarm, wl_secs_t target)
{
    xSemaphoreTake(s_finish, portMAX_DELAY);
    s_finishing = true;
    if (!s_end[0]) strlcpy(s_end, s_trace.step, sizeof(s_end));   /* 没失败、没问服务端（收起）：记收尾前最后一步 */
    step("off");
    if (s_epd_on) epd_off();
    wl_secs_t now = rtc_now();
    wl_secs_t at = wl_alarm_time(target, now);
    bool alarm_ok = true;
    if (alarm) {
        struct tm tm;
        tm_of(at, &tm);
        alarm_ok = pcf_set_alarm_at(&tm) == ESP_OK;
        log_time(alarm_ok ? "闹钟定在" : "闹钟没设上，改用深睡，原定", at);
    } else if (pcf_disable_alarm() == ESP_OK) {
        ESP_LOGI(TAG, "不设闹钟：按一下 PWR 才会再醒");
    }
    s_st.awake_ms = (uint32_t)ms();
    int64_t secs = (ms() + 999) / 1000;
    s_secs = secs < 1 ? 1 : secs > 255 ? 255 : (int)secs;   /* hist 里这次条目收尾：接上醒了几秒 */
    save_state();
    s_trace.magic = 0;   /* 正常收尾，下次不报崩溃 */

    bool usb = false;
#ifdef CONFIG_EINK_DEBUG_USB_AWAKE
    axp_battery_t b;
    usb = axp_battery(&b) == ESP_OK && b.usb;
    if (usb) ESP_LOGI(TAG, "调试开关：插着 USB，不关机");
#endif
    if (alarm_ok && !usb) {
        ESP_LOGI(TAG, "醒了 %lu ms，整机关电", (unsigned long)s_st.awake_ms);
        vTaskDelay(pdMS_TO_TICKS(20));   /* 让日志发出去 */
        axp_power_off();
        vTaskDelay(pdMS_TO_TICKS(2000));
        ESP_LOGE(TAG, "电源芯片没关掉电，改用深睡");
    }
    deep_sleep(alarm ? at - rtc_now() : 0);
}

/* 记一次失败，返回下次重试的时刻（第一次失败时记下时刻） */
static wl_secs_t note_fail(const char *why)
{
    wl_secs_t now = rtc_now();
    strlcpy(s_st.fail, why, sizeof(s_st.fail));
    strlcpy(s_end, why, sizeof(s_end));
    if (!s_st.failing || now < s_st.first_fail) {
        s_st.failing = true;
        s_st.first_fail = now;
    }
    ESP_LOGW(TAG, "这次失败在 %s，离第一次失败 %lld 分钟", why, (long long)(now - s_st.first_fail) / 60);
    return wl_backoff_next(s_st.first_fail, now);
}

/* 主流程里的失败：屏幕不动；有人按了 PWR（0.2.15），或者失败满 60 分钟，还没贴过底条就贴上。
 * 按了没问到时屏要有个交代：底条写着"画面停在 …"，人一看就知道这次没更新上，不会以为按坏了。 */
static wl_secs_t failed(const char *why)
{
    net_wifi_off();
    wl_secs_t next = note_fail(why);
    char meta[SS_META + 1];
    bool have_bar = ss_load(&FLASH, &BAR_RING, s_bar, meta);
    bool manual = s_wake == WL_WAKE_SHORT;
    if (wl_should_paste_bar(s_st.first_fail, rtc_now(), s_st.bar, have_bar, manual)) {
        ESP_LOGW(TAG, "%s，贴上底条", manual ? "按了 PWR 没问到" : "连不上满 60 分钟");
        paste_bar();
    }
    return next;
}

/* 27 秒上限：不管主流程卡在哪，按失败收尾关机。
 * 到点时如果正在全刷，先等它刷完，不在刷到一半时断屏幕的电（BUSY 卡死的话，主任务的看门狗会重启）。 */
static void guard(void *arg)
{
    int64_t left = CAP_MS - ms();
    if (left > 0) vTaskDelay(pdMS_TO_TICKS(left));
    ESP_LOGE(TAG, "醒着超过 %d 秒（卡在 %s），强制收尾", CAP_MS / 1000, s_trace.step);
    while (s_drawing) vTaskDelay(pdMS_TO_TICKS(50));
    /* 按了没问到、贴完底条后收尾时，等屏断电那 2 秒可能刚好过 27 秒：主流程已在收尾就不再记失败，等它关机
     * （真卡在收尾里，主任务的看门狗会重启） */
    if (s_finishing) vTaskDelay(portMAX_DELAY);
    if (s_stowing) finish(false, 0);
    char why[24];
    snprintf(why, sizeof(why), "cap:%s", s_trace.step);
    finish(true, note_fail(why));
}

/* ---- 低电量：贴底条、不设闹钟、关机（阶段 4） ---- */

/* 屏上还没贴过底条才贴（低电量时每按一次 PWR 都走这里，不重复刷）；记下 lowbat，充上电恢复后随来问报给服务端。
 * 底条上写的是"停止更新 · 画面停在 …"，电量多少在网页上看。不返回。 */
static void low_battery(const char *why, int bat, int mv)
{
    net_wifi_off();
    step("lowbat");
    ESP_LOGW(TAG, "低电量（%s：%d%%，%d mV）：贴底条、不设闹钟、关机；插上 USB 或换电池后按一下 PWR 恢复", why, bat, mv);
    strlcpy(s_st.fail, "lowbat", sizeof(s_st.fail));
    strlcpy(s_end, "lowbat", sizeof(s_end));
    char meta[SS_META + 1];
    if (!s_st.bar && ss_load(&FLASH, &BAR_RING, s_bar, meta)) paste_bar();
    finish(false, 0);
}

/* ---- 按住：收起 ---- */

static void stow(void)
{
    s_stowing = true;
    step("stow");
    ESP_LOGI(TAG, "按住 PWR：收起。取消闹钟、贴底条、关机，之后不再自己醒；再短按一次恢复");
    pcf_disable_alarm();
    char meta[SS_META + 1];
    if (ss_load(&FLASH, &BAR_RING, s_bar, meta)) {
        paste_bar();
    } else {
        ESP_LOGW(TAG, "Flash 里还没有底条，只取消闹钟");
    }
    s_st.failing = false;
    finish(false, 0);
}

/* ---- 一次正常的醒来：问服务端、要刷就刷 ---- */

/* 局刷要屏上现在那张图：另要一块 48KB 内存，从图槽再读一遍（s_img 这时已经换成新图了）。拿不到返回 NULL */
static uint8_t *load_old(void)
{
    char meta[SS_META + 1];
    uint8_t *old = heap_caps_malloc(WL_EPD_BYTES, MALLOC_CAP_8BIT);
    if (old && ss_load(&FLASH, &IMG_RING, old, meta) && device_valid_hash(meta)) return old;
    ESP_LOGW(TAG, "局刷要的旧图拿不到（%s），改全刷", old ? "图槽读不出来" : "内存不够");
    free(old);
    return NULL;
}

static int budget(int want_ms)
{
    int64_t left = NET_END_MS - (ms() - s_cycle_start_ms);
    return left < want_ms ? (int)(left > 0 ? left : 0) : want_ms;
}

/* 0.2.12：连不上或超时就换个新连接再问一次（够时间才问，见 wl_should_retry）。
 * 热点时通时断时，一个连接常卡到时间用完，换个连接反而可能通；第一次只给 6 秒，给第二次留出时间。 */
static int get_twice(const char *what, const char *url, const char *token, uint8_t *buf, int cap, int *n,
                     char *hash, int hash_cap)
{
    int64_t t = ms();
    int st = net_get(url, token, buf, cap, n, hash, hash_cap, wl_first_try_ms(budget(10000)));
    int left = budget(10000);
    if (!wl_should_retry(st, left)) return st;
    ESP_LOGW(TAG, "%s：%lld ms 没问到，还剩 %d ms，换个连接再问一次", what, ms() - t, left);
    st = net_get(url, token, buf, cap, n, hash, hash_cap, left);
    ESP_LOGI(TAG, "%s：再问一次%s", what, st == 200 ? "成功了" : "还是没成");
    return st;
}

static wl_secs_t cycle(const cfg_t *c)
{
    static char js[2048];
    char meta[SS_META + 1], shown[24] = "", q[WL_QUERY_CAP], url[WL_URL_CAP], hash[24];
    int n;

    /* 电量读三次取中间值（阶段 0 见过单次读成 -1%） */
    int bat = -1, mv = -1, chg = -1, usb = -1, p[3], v[3], k = 0;
    axp_battery_t b;
    for (int i = 0; i < 3; i++) {
        if (axp_battery(&b) == ESP_OK) {
            p[k] = b.percent;
            v[k++] = b.mv;
            chg = b.charging;
            usb = b.usb;
        }
    }
    if (k == 3) {
        bat = wl_median3(p[0], p[1], p[2]);
        mv = wl_median3(v[0], v[1], v[2]);
    } else if (k) {
        bat = p[k - 1];
        mv = v[k - 1];
    }
    ESP_LOGI(TAG, "电池：%d%%，%d mV，USB %d，充电 %d", bat, mv, usb, chg);
    if (wl_low_battery(bat, mv, usb, CONFIG_EINK_LOW_BAT_PCT, CONFIG_EINK_LOW_BAT_MV)) low_battery("醒来时", bat, mv);

    /* 温湿度（0.2.3 起，服务端规则 35）：连 Wi-Fi、刷屏之前读，板子刚醒还凉；读不到（CRC 不对再读一次）就不报 */
    int tc = 0, rh = 0;
    bool climate = false;
    for (int i = 0; i < 2 && !climate; i++) {
        uint8_t raw[6];
        climate = shtc3_read_raw(raw) == ESP_OK && wl_shtc3_parse(raw, &tc, &rh);
    }
    if (climate) ESP_LOGI(TAG, "温湿度：%s%d.%d℃，%d%%", tc < 0 ? "-" : "", abs(tc) / 10, abs(tc) % 10, rh);
    else ESP_LOGW(TAG, "温湿度没读到，这次不报");

    /* 屏上是哪张图：图槽里那份完整、编号对，才报 shown；否则报空，服务端按开机全刷 */
    if (ss_load(&FLASH, &IMG_RING, s_img, meta) && device_valid_hash(meta)) {
        snprintf(shown, sizeof(shown), "%s:bw", meta);
    }

    step("wifi");
    int rssi = 0;
    net_ap_t ap = {.channel = s_st.channel};
    memcpy(ap.bssid, s_st.bssid, sizeof(ap.bssid));
    int64_t t = ms();
    if (net_wifi_connect(c->ssid, c->pass, &ap, budget(WIFI_MS), &rssi) != ESP_OK) {
        return failed("wifi");
    }
    ESP_LOGI(TAG, "Wi-Fi 连上了：%lld ms，信号 %d dBm%s", ms() - t, rssi, net_wifi_fast() ? "（快连）" : "");
    /* 0.2.10：先确认和热点真的通了再问（NAS 热点隔 1 分钟重连时头十来秒几乎不通，#932）；留 8 秒给问服务端和拉图 */
    step("link");
    link_wait(budget(NET_END_MS) - 8000);
    /* 0.2.6：https:// 地址每个请求都要 TLS 握手，mbedTLS 一次要几十 KB 内存（收 16 KB、发 4 KB 缓冲），真机看够不够 */
    ESP_LOGI(TAG, "空闲内存 %u KB，最大一块 %u KB", (unsigned)(heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024),
             (unsigned)(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL) / 1024));
    /* 带着 Wi-Fi 的负载再量一次电压：电量百分比还高、电压已经撑不住时，也按低电量收尾 */
    if (axp_battery(&b) == ESP_OK && wl_low_battery(-1, b.mv, b.usb, CONFIG_EINK_LOW_BAT_PCT, CONFIG_EINK_LOW_BAT_MV)) {
        low_battery("连 Wi-Fi 时", bat, b.mv);
    }
    if (net_wifi_ap(&ap) == ESP_OK) {
        s_st.channel = ap.channel;
        memcpy(s_st.bssid, ap.bssid, sizeof(s_st.bssid));
    }

    step("next");
    wl_report_t r = {.shown = shown, .dirty = s_st.dirty, .partial = PARTIAL_ON, .force_manual = s_wake == WL_WAKE_SHORT, .bat = bat,
                     .mv = mv, .chg = chg, .usb = usb, .fw = esp_app_get_description()->version, .rssi = rssi,
                     .awake_ms = s_st.awake_ms, .wake = wl_wake_name(s_wake), .reset = reset_name(),
                     .fail = s_st.fail, .hist = s_hist, .climate = climate, .tc = tc, .rh = rh};
    if (!wl_next_query(q, sizeof(q), &r)) return failed("next-url");
    int w = snprintf(url, sizeof(url), "%s/api/v1/eink/next?%s", c->server, q);   /* A-NAS 的路径（#682），原型也认 */
    if (w < 0 || w >= (int)sizeof(url)) return failed("next-url");
    t = ms();
    int st = get_twice("问服务端", url, c->token, (uint8_t *)js, sizeof(js) - 1, &n, NULL, 0);
    if (st != 200) {
        ESP_LOGW(TAG, "问服务端失败：%d（-1 连不上或超时；401 令牌不对；403 路径不对）", st);
        return failed(st == -1 ? "next-conn" : "next-http");
    }
    js[n] = '\0';
    device_reply_t reply;
    if (!device_parse_reply(js, (size_t)n, PARTIAL_ON, &reply)) {
        ESP_LOGW(TAG, "服务端的回答看不懂（%d 字节）", n);
        return failed("next-json");
    }
    ESP_LOGI(TAG, "服务端（%lld ms）：%s %s；服务端时间 %s，下次 %s", ms() - t,
             reply.full ? "full" : reply.partial ? "partial" : "none", reply.reason, reply.server_time, reply.next_at);
    bool redraw = reply.full || reply.partial;

    /* 校时钟、定下次 */
    wl_secs_t server, target;
    if (wl_reply_times(reply.server_time, reply.next_at, &server, &target)) {
        wl_secs_t now = rtc_now();
        if (llabs(server - now) >= 2) {
            ESP_LOGI(TAG, "校时钟：差 %lld 秒", (long long)(server - now));
            if (s_st.failing) s_st.first_fail += server - now;   /* 第一次失败的时刻跟着平移，退避和贴底条仍按真实经过的时间算 */
            set_clock(server);
        }
    } else {
        ESP_LOGW(TAG, "服务端没给能用的 server_time / next_at，%d 秒后再问", WL_DEFAULT_POLL_S);
        target = rtc_now() + WL_DEFAULT_POLL_S;
    }

    if (redraw) {
        step("bin");
        snprintf(url, sizeof(url), "%s%s", c->server, reply.bin);
        t = ms();
        st = get_twice("拉图", url, c->token, s_img, WL_EPD_BYTES, &n, hash, sizeof(hash) - 3);
        if (st != 200 || n != WL_EPD_BYTES || !device_valid_hash(hash)) {
            ESP_LOGW(TAG, "拉图失败：状态 %d，%d 字节（应为 %d），哈希%s", st, n, WL_EPD_BYTES, hash[0] ? "有" : "没有");
            return failed(st == 200 ? "bin-size" : "bin-http");   /* 屏幕不动，留着上一张 */
        }
        ESP_LOGI(TAG, "拉图 %d 字节，%lld ms，哈希 %s", n, ms() - t, hash);
    }

    /* 底条每次都拉：上面写着"画面停在 M月D日 HH:MM"，就是这次问到的时间。拉不下来就留着 Flash 里旧的那张 */
    step("bar");
    const char *note = "";
    snprintf(url, sizeof(url), "%s%s", c->server, reply.bar);   /* 服务端给的底条地址（原型或 A-NAS） */
    st = get_twice("拉底条", url, c->token, s_bar, WL_BAR_BYTES, &n, NULL, 0);
    bool bar_ok = st == 200 && n == WL_BAR_BYTES;
    if (!bar_ok) {
        ESP_LOGW(TAG, "拉底条失败：状态 %d，%d 字节，留着旧的", st, n);
        note = "bar-http";
    }
    net_wifi_off();

    const char *done = "none";   /* hist 里这次的结果：none 没刷、full 全刷、part 局刷 */
    if (redraw) {
        step("draw");
        uint8_t *old = reply.partial ? load_old() : NULL;
        bool part = wl_use_partial(PARTIAL_ON, reply.partial, old != NULL, s_st.dirty);
        if (old && !part) ESP_LOGW(TAG, "屏上贴过东西（dirty=1），改全刷");
        done = part ? "part" : "full";
        /* 刷之前先记脏，新图存进图槽才清零：中途断电或存图失败，下次带 dirty=1 去问，服务端让它全刷，
         * 不会因为编号没变就把刷了一半的屏留着，局刷版也不会拿错的旧图去局刷 */
        s_st.dirty = true;
        save_state();   /* 两版都存一次：刷屏时被切电，hist 里这次就停在 draw */
        if (draw(part ? old : NULL, s_img, WL_FULL_RECT)) {
            s_st.bar = false;   /* 整屏重画过，底条没了，不管下面存图成不成 */
            step("save");   /* 屏进深睡后要等 2 秒，正好存 Flash */
            if (ss_save(&FLASH, &IMG_RING, s_img, hash)) {
                s_st.dirty = false;
            } else {
                ESP_LOGW(TAG, "画面已刷新，但存进图槽失败");
                note = "save";
            }
        } else {
            note = "draw";
        }
        free(old);
    }
    if (bar_ok && !ss_save(&FLASH, &BAR_RING, s_bar, NULL)) {
        ESP_LOGW(TAG, "底条存进 Flash 失败");
        note = "save";
    }
    s_st.failing = false;
    strlcpy(s_st.fail, note, sizeof(s_st.fail));
    strlcpy(s_end, note[0] ? note : done, sizeof(s_end));
    return target;
}

#ifdef CONFIG_EINK_USB_BENCH
static bool usb_powered(void)
{
    axp_battery_t b;
    return axp_battery(&b) == ESP_OK && b.usb;
}

static void usb_bench(const cfg_t *c)
{
    usb_serial_jtag_driver_config_t usb = USB_SERIAL_JTAG_DRIVER_CONFIG_DEFAULT();
    if (usb_serial_jtag_driver_install(&usb) != ESP_OK) {
        ESP_LOGE(TAG, "USB 调试串口初始化失败");
        finish(false, 0);
        return;
    }
    usb_serial_jtag_vfs_use_driver();
    s_trace.magic = 0;
    while (usb_powered()) {
        if (s_wdt) esp_task_wdt_reset();
        uint8_t command;
        if (usb_serial_jtag_read_bytes(&command, 1, pdMS_TO_TICKS(250)) != 1) continue;
        if (command == '?') {
            printf("USB BENCH ready %s\n", esp_app_get_description()->version);
            fflush(stdout);
            continue;
        }
        if (command != 'p' && command != 'f') continue;

        bool full = command == 'f';
        const char *action = full ? "full" : "poll";
        s_cycle_start_ms = ms();
        s_wake = full ? WL_WAKE_SHORT : WL_WAKE_OTHER;
        cycle(c);
        if (s_epd_on) epd_off();
        s_st.awake_ms = (uint32_t)(ms() - s_cycle_start_ms);
        save_state();
        s_trace.magic = 0;
        printf("USB BENCH done %s %s %lu ms\n", action,
               s_st.fail[0] ? s_st.fail : "ok", (unsigned long)s_st.awake_ms);
        fflush(stdout);
    }
    finish(false, 0);
}
#endif

/* 没法干活（nvs 坏了、没写配置）：留 10 秒日志，然后不设闹钟关机，等人处理 */
static void give_up(const char *why)
{
    ESP_LOGE(TAG, "%s", why);
    strlcpy(s_end, "giveup", sizeof(s_end));
    vTaskDelay(pdMS_TO_TICKS(10000));
    finish(false, 0);
}

void app_main(void)
{
    /* ---- 1. 先读、后关（目标 0.3 秒内）：闹钟标志不清，INT 一直拉着 PWR 线 ---- */
    gpio_config_t g45 = {.pin_bit_mask = 1ULL << RTC_INT_GPIO, .mode = GPIO_MODE_INPUT, .pull_up_en = 1};
    gpio_config(&g45);
    esp_rom_delay_us(50);
    bool int_low = gpio_get_level(RTC_INT_GPIO) == 0;
    bool fired = false, alarm;
    if (pcf_init() == ESP_OK && pcf_alarm_fired(&fired) == ESP_OK) {
        alarm = fired;
    } else {
        alarm = int_low;   /* 读不出标志：看 GPIO45 */
    }
    /* 读完就关闹钟（顺带清标志）：醒着时不留闹钟，免得醒着时到点、拉住 PWR 线 10 秒被电源芯片强制关机；
     * 收尾的 finish() 会重新设好或关掉。 */
    pcf_disable_alarm();

    uint8_t src = 0;
    bool ks = false, kl = false;
    bool pmu = axp_init() == ESP_OK;
    if (pmu) {
        axp_pwron_status(&src);
        axp_setup();   /* 每次开机重设：充电 4.2V/200mA、轻点（128 ms）开机、10 秒强制关机、10%/5%、不给 RTC 座充电。
                        * 要在读按键中断之前：它打开短按、长按中断，库才认得这两个标志（不清中断状态，开机时记下的按键还在） */
        axp_key_irq(&ks, &kl);
    }

    gpio_config_t key = {.pin_bit_mask = 1ULL << KEY_GPIO, .mode = GPIO_MODE_INPUT};   /* 板上有上拉 R24 */
    gpio_config(&key);
    esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
    bool down = !alarm && key_down();   /* 闹钟拉的也是这条线：闹钟叫醒的不看按键 */
    uint32_t held = 0;
    if (down) {
        while (ms() < WL_LONG_PRESS_MS && key_down()) vTaskDelay(pdMS_TO_TICKS(20));
        held = key_down() ? (uint32_t)ms() : 0;
    }
    /* 0x20 只在电源芯片开机时更新：ESP 自己重启（看门狗、崩溃、欠压、USB 复位）后它还是旧值，所以只在上电复位时看 */
    esp_reset_reason_t rr = esp_reset_reason();
    wl_wake_in_t in = {.alarm = alarm || cause == ESP_SLEEP_WAKEUP_TIMER,
                       .key_line = (rr == ESP_RST_POWERON && (src & 1)) || cause == ESP_SLEEP_WAKEUP_EXT0,
                       .key_irq = ks || kl,
                       .key_down = down,
                       .held_ms = held};
    s_wake = wl_classify_wake(&in);
    static const char *names[] = {"其他", "闹钟", "短按", "按住"};
    ESP_LOGI(TAG, "固件 %s，重启原因 %s；闹钟标志 %d，GPIO45 %d，开机原因 0x%02x，按键中断 短 %d 长 %d，"
                  "PWR %s（%lu ms）→ %s",
             esp_app_get_description()->version, reset_name(), fired, !int_low, src, ks, kl,
             down ? "按着" : "没按", (unsigned long)held, names[s_wake]);

    /* ---- 2. 看门狗、27 秒上限、上次是不是崩了 ---- */
    s_finish = xSemaphoreCreateMutex();
    bool crashed = rr == ESP_RST_PANIC || rr == ESP_RST_INT_WDT || rr == ESP_RST_TASK_WDT || rr == ESP_RST_WDT ||
                   rr == ESP_RST_BROWNOUT;
    char crash[24] = "";
    if (crashed && s_trace.magic == TRACE_MAGIC) {
        s_trace.step[sizeof(s_trace.step) - 1] = '\0';
        snprintf(crash, sizeof(crash), "%s:%s", reset_name(), s_trace.step);
        ESP_LOGW(TAG, "上次没跑完：%s", crash);
    }
    s_main = xTaskGetCurrentTaskHandle();
    s_wdt = esp_task_wdt_add(NULL) == ESP_OK;
#ifdef CONFIG_EINK_USB_BENCH
    bool bench = pmu && usb_powered();
#else
    bool bench = false;
#endif
    if (!bench) xTaskCreate(guard, "guard", 6144, NULL, 10, NULL);

    step("nvs");
    if (nvs_flash_init() != ESP_OK) {
        /* 不自动擦：擦了配置就没了。重新运行 provision.py 会整块重写 nvs。 */
        give_up("nvs 打不开：重新运行 provision.py 写配置");
    }
    load_state();
    if (crash[0]) strlcpy(s_st.fail, crash, sizeof(s_st.fail));

    /* 这次在 hist 里的条目：开头是醒来时刻 HHMM 和怎么醒，马上存一次，被切电也看得出这次开过机 */
    int y, mo, d, hh, mi, sec;
    wl_split(rtc_now(), &y, &mo, &d, &hh, &mi, &sec);
    static const char wake_ch[] = {[WL_WAKE_OTHER] = 'o', [WL_WAKE_ALARM] = 'a', [WL_WAKE_SHORT] = 'k', [WL_WAKE_LONG] = 'L'};
    snprintf(s_head, sizeof(s_head), "%02d%02d%c", hh % 100, mi % 100, wake_ch[s_wake]);
    ESP_LOGI(TAG, "最近几次醒来（旧的在前）：%s；这次 %s", s_hist[0] ? s_hist : "（没有记录）", s_head);
    save_state();

    static cfg_t cfg;
    if (!load_cfg(&cfg)) {
        give_up("还没有设备配置：运行 provision.py 写入 Wi-Fi、服务端地址和令牌");
    }
    s_img = heap_caps_malloc(WL_EPD_BYTES, MALLOC_CAP_8BIT);
    s_bar = heap_caps_malloc(WL_BAR_BYTES, MALLOC_CAP_8BIT);
    s_part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, 0x40, "screen");
    if (!s_img || !s_bar || !s_part) {
        give_up("内存不够或者没有 screen 分区（分区表见 partitions.csv）");
    }
    if (!pmu) ESP_LOGE(TAG, "电源芯片连不上：屏幕没电、关不了机，这次只能深睡");

#ifdef CONFIG_EINK_USB_BENCH
    if (bench) {
        usb_bench(&cfg);
        return;
    }
#endif
    if (s_wake == WL_WAKE_LONG) {
        stow();
    }
    if (crash[0]) {
        /* 上次看门狗或崩溃重启了：这次不联网，直接按失败退避，免得一次醒来里重跑好几遍、超过 30 秒 */
        ESP_LOGE(TAG, "上次没跑完，这次不联网，按失败退避");
        finish(true, note_fail(crash));
    }
    finish(true, cycle(&cfg));
}

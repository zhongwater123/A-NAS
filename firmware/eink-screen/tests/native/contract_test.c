/* 与 A-NAS 共用的设备接口样例（A-NAS 的 internal/eink/testdata/device/，那边的 README 说明每个文件）：
 * 固件拼的查询串和样例逐字节相同，NAS 的两种回答读得懂，整屏和底条的字节寻址对得上。
 * 用法：contract-tests <样例目录>；由 tools/test_network_native.py（make firmware-test）编译运行。 */
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "protocol.h"
#include "wake_logic.h"

static int checks, fails;
#define CHECK(c)                                                       \
    do {                                                               \
        checks++;                                                      \
        if (!(c)) {                                                    \
            fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #c);    \
            fails++;                                                   \
        }                                                              \
    } while (0)

static const char *s_dir;

/* 读一个样例文件；放不下或读不到就退出（样例是这次测试的前提） */
static size_t slurp(const char *name, void *buf, size_t cap)
{
    char path[1024];
    snprintf(path, sizeof(path), "%s/%s", s_dir, name);
    FILE *f = fopen(path, "rb");
    if (!f) {
        fprintf(stderr, "读不到 %s\n", path);
        exit(2);
    }
    size_t n = fread(buf, 1, cap, f);
    int more = fgetc(f);
    fclose(f);
    if (more != EOF) {
        fprintf(stderr, "%s 比 %zu 字节长\n", path, cap);
        exit(2);
    }
    return n;
}

/* 1 位图：每字节高位在左，1 是白 */
static bool black(const uint8_t *img, int row_bytes, int x, int y)
{
    return !(img[y * row_bytes + x / 8] & (0x80 >> (x % 8)));
}

static int count_black(const uint8_t *img, size_t len)
{
    int n = 0;
    for (size_t i = 0; i < len; i++)
        for (int b = 0; b < 8; b++) n += !(img[i] & (0x80 >> b));
    return n;
}

static void test_query(void)
{
    char want[WL_QUERY_CAP + 2] = {0}, got[WL_QUERY_CAP];
    size_t n = slurp("next-query.txt", want, sizeof(want) - 1);
    if (n && want[n - 1] == '\n') want[--n] = 0;
    /* 短按叫醒、贴过底条，带齐各项上报：和样例同一组值 */
    wl_report_t r = {.shown = "0123456789abcdef:bw", .dirty = true, .force_manual = true, .bat = 87, .mv = 4012,
                     .chg = 1, .usb = 0, .fw = "0.2.5-s3", .rssi = -55, .awake_ms = 4321, .wake = "key",
                     .reset = "poweron", .fail = "cap:next", .hist = "0712a-none-4.0715k-wifi-11",
                     .climate = true, .tc = 231, .rh = 55};
    CHECK(wl_next_query(got, sizeof(got), &r));
    CHECK(!strcmp(got, want));
}

static void test_answers(void)
{
    char json[1024];
    device_reply_t r;
    wl_secs_t server, next;

    size_t n = slurp("next-full.json", json, sizeof(json) - 1);
    json[n] = 0;
    CHECK(device_parse_reply(json, n, false, &r));
    CHECK(r.full && !r.partial);
    CHECK(!strcmp(r.bin, "/api/v1/eink/screen.bin?h=0123456789abcdef"));
    CHECK(!strcmp(r.bar, "/api/v1/eink/screen-bar.bin"));
    CHECK(!strcmp(r.reason, "有人按了电源键"));
    CHECK(wl_reply_times(r.server_time, r.next_at, &server, &next) && next - server == 60);

    n = slurp("next-none.json", json, sizeof(json) - 1);
    json[n] = 0;
    CHECK(device_parse_reply(json, n, false, &r));
    CHECK(!r.full && !r.partial);
    CHECK(!strcmp(r.bar, "/api/v1/eink/screen-bar.bin"));
    CHECK(!strcmp(r.reason, "内容没变"));
    CHECK(wl_reply_times(r.server_time, r.next_at, &server, &next) && next - server == 60);
}

static void test_pictures(void)
{
    static uint8_t img[WL_EPD_BYTES], bar[WL_BAR_BYTES];
    CHECK(slurp("screen-pattern.bin", img, sizeof(img)) == WL_EPD_BYTES);
    CHECK(count_black(img, sizeof(img)) == 4);
    CHECK(black(img, WL_ROW_BYTES, 0, 0) && black(img, WL_ROW_BYTES, 9, 0) && black(img, WL_ROW_BYTES, 0, 1) &&
          black(img, WL_ROW_BYTES, 799, 479));

    CHECK(slurp("bar-pattern.bin", bar, sizeof(bar)) == WL_BAR_BYTES);
    CHECK(count_black(bar, sizeof(bar)) == 3);
    memset(img, 0xFF, sizeof(img));
    wl_paste_bar(img, bar);   /* 贴进整屏左下：x 0–591、y 400–479 */
    CHECK(count_black(img, sizeof(img)) == 3);
    CHECK(black(img, WL_ROW_BYTES, 0, WL_BAR_Y) && black(img, WL_ROW_BYTES, 8, WL_BAR_Y + 1) &&
          black(img, WL_ROW_BYTES, WL_BAR_ROW_BYTES * 8 - 1, WL_BAR_Y + WL_BAR_ROWS - 1));
}

int main(int argc, char **argv)
{
    if (argc != 2) {
        fprintf(stderr, "用法：%s <A-NAS 的 internal/eink/testdata/device>\n", argv[0]);
        return 2;
    }
    s_dir = argv[1];
    test_query();
    test_answers();
    test_pictures();
    printf("与 A-NAS 共用的样例：%d 项，%d 项不对（%s）\n", checks, fails, s_dir);
    return fails ? 1 : 0;
}

/* 醒来流程里不碰硬件的判断，全部写成纯 C，tests/native/wake_test.c 在电脑上直接测。
 * 时间一律用"从 2000-01-01 00:00:00 起的秒数"（本地时间，和服务端的 server_time / next_at 同一个时区），
 * 时钟芯片只存 2000–2099 年，正好对得上。 */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define WL_EPD_BYTES 48000      /* 整屏：800×480，每行 100 字节 */
#define WL_ROW_BYTES 100
#define WL_BAR_BYTES 5920       /* 底条：592×80，每行 74 字节，贴在 x 0–591、y 400–479 */
#define WL_BAR_ROW_BYTES 74
#define WL_BAR_ROWS 80
#define WL_BAR_Y 400

#define WL_LONG_PRESS_MS 2000   /* 开机后这么久还按着 PWR，就是"按住"（收起） */
#define WL_DEFAULT_POLL_S 900   /* 服务端没给能用的 next_at 时，隔多久再来问 */
#define WL_BAR_AFTER_S 3600     /* 从第一次失败算起，满这么久还连不上就贴底条 */
#define WL_MIN_LEAD_S 15        /* 闹钟至少定在"现在"之后这么多秒，免得还没关机就响了 */

typedef int64_t wl_secs_t;

/* ---- 时间 ---- */
bool wl_valid_time(int year, int mon, int day, int hour, int min, int sec);   /* mon 1–12，year 2000–2099 */
wl_secs_t wl_secs(int year, int mon, int day, int hour, int min, int sec);
void wl_split(wl_secs_t t, int *year, int *mon, int *day, int *hour, int *min, int *sec);
/* 服务端的时间格式：YYYY-MM-DDTHH:MM:SS，正好 19 个字符 */
bool wl_parse_time(const char *s, wl_secs_t *out);

/* 服务端答复里的两个时间都对、而且下次在 0–24 小时之后，才返回 true */
bool wl_reply_times(const char *server_time, const char *next_at, wl_secs_t *server, wl_secs_t *next);
/* 闹钟定在哪一刻：target，但至少在 now 之后 WL_MIN_LEAD_S 秒 */
wl_secs_t wl_alarm_time(wl_secs_t target, wl_secs_t now);

/* ---- 失败退避 ---- */
/* 从第一次失败算起，第 5、15、30、60 分钟各重试一次，之后每 60 分钟一次。返回 now 之后的下一个重试时刻。 */
wl_secs_t wl_backoff_next(wl_secs_t first_fail, wl_secs_t now);
/* ---- 一次醒来里再问一次（0.2.12） ----
 * 热点时通时断时，一个连接常常卡死到这次醒来的时间用完；换一个新连接反而可能通。
 * 所以剩的时间够"先试 WL_TRY_MS、再留 WL_RETRY_MIN_MS"时，第一次只给 WL_TRY_MS；
 * 只有连不上或超时（-1）才再问，401、403、404、内容太大都不再问。 */
#define WL_TRY_MS 6000          /* 0.2.11 实测：问服务端成功的九成在 5.9 秒内，中位 2.7 秒 */
#define WL_RETRY_MIN_MS 3500    /* 再问一次至少留这么久，不够就不问 */
/* 第一次请求给多久：left_ms 是这次请求最多能用的时间 */
int wl_first_try_ms(int left_ms);
/* 第一次失败后要不要再问：status 是第一次的结果，left_ms 是这时还剩的时间 */
bool wl_should_retry(int status, int left_ms);

/* 这次失败要不要贴底条：屏上还没贴过底条（bar=0）、Flash 里有底条，并且是有人按了 PWR（manual，0.2.15 起：
 * 按了没问到要马上让人知道，不然看着像坏了），或者失败满 60 分钟（留 1 分钟余量） */
bool wl_should_paste_bar(wl_secs_t first_fail, wl_secs_t now, bool bar, bool have_bar, bool manual);
/* 把底条贴进整屏图的左下角（原画面 + 底条，全刷时整屏重画） */
void wl_paste_bar(uint8_t *img, const uint8_t *bar);
/* 低电量（阶段 4）：插着 USB（usb=1）一律不算；电量 0–pct_min% 或电压低于 mv_min 毫伏算低。
 * 读不到的值传 -1，不拿它判断（电源芯片读不出来时不关机，照常联网）。 */
bool wl_low_battery(int pct, int mv, int usb, int pct_min, int mv_min);

/* ---- 局刷（阶段 4，Kconfig 的 EINK_PARTIAL 打开才用） ---- */
/* 屏上的一块，单位像素，左上含、右下不含，和整屏图同一个坐标：横屏 800×480，x 向右（每行 100 字节，字节里高位在左），y 向下。
 * 原样传给驱动 EPD_3IN97_Display_Partial 的四个参数。注意：这是假设，没在真机上确认过——驱动局刷前会硬件复位，
 * 不重设数据方向（0x11）和 0x01，而全刷的 Init 设的是 0x11=0x01（y 递减），两者显存行序可能不一致，见 README"只能真机看的"。 */
typedef struct {
    int x0, y0, x1, y1;
} wl_rect_t;
#define WL_FULL_RECT ((wl_rect_t){0, 0, 800, 480})
#define WL_BAR_RECT ((wl_rect_t){0, WL_BAR_Y, WL_BAR_ROW_BYTES * 8, WL_BAR_Y + WL_BAR_ROWS})   /* x 0–591、y 400–479 */
/* 驱动局刷这一块时，从传给它的图里读多少字节（图要按这一块的宽度一行行排）。
 * 只认左右边都对齐 8 像素、在屏内、不为空的块，别的返回 0。 */
size_t wl_partial_bytes(wl_rect_t r);
/* 这次用不用局刷：开关开着、这次想局刷（服务端答 partial，或者是贴底条）、屏上确定就是图槽里那张图
 * （slot_ok：图槽读得出来、编号对）、屏上没有设备自己画的东西（dirty=0），四样都满足才局刷，否则全刷。 */
bool wl_use_partial(bool enabled, bool want, bool slot_ok, bool dirty);

/* ---- 怎么醒的 ---- */
typedef enum { WL_WAKE_OTHER, WL_WAKE_ALARM, WL_WAKE_SHORT, WL_WAKE_LONG } wl_wake_t;
typedef struct {
    bool alarm;         /* 时钟芯片的闹钟标志（读不出来时看 GPIO45），或调试版的深睡定时醒 */
    bool key_line;      /* 电源芯片记的开机原因是 PWRON 线被拉低（只在上电复位时算），或调试版被 PWR 键从深睡叫醒 */
    bool key_irq;       /* 电源芯片记下了 PWR 短按或长按 */
    bool key_down;      /* 开机时（闹钟标志清掉以后）PWR 还按着 */
    uint32_t held_ms;   /* PWR 从开机算一直按到第几毫秒 */
} wl_wake_in_t;
/* 闹钟优先（闹钟拉的是同一条线，别把它当成按键）；开机 2 秒还按着是"按住"；有按键的迹象是"短按"；其余是"其他" */
wl_wake_t wl_classify_wake(const wl_wake_in_t *in);
const char *wl_wake_name(wl_wake_t w);   /* 上报用：alarm、key、other */

/* ---- 上报字段 ---- */
typedef struct {
    const char *shown;      /* 屏上这张图的编号，没有就是空串 */
    bool dirty;
    bool partial;           /* 支持局刷（EINK_PARTIAL 打开）：报 partial=1，否则报 0 */
    bool force_manual;     /* 短按叫醒：force=手动 */
    int bat, mv, chg, usb;  /* 读不到就是 -1，不报 */
    const char *fw;
    int rssi;
    uint32_t awake_ms;      /* 上次醒着多久 */
    const char *wake, *reset, *fail;
    const char *hist;       /* 这次之前最近几次醒来（见 wl_hist_add），空串或 NULL 不报 */
    bool climate;           /* 读到了温湿度才报 tc、rh（0.2.3 起） */
    int tc, rh;             /* 温度×10（℃）、相对湿度（%） */
} wl_report_t;
/* 查询参数：字母数字和 -_.~ 原样，其余按 UTF-8 字节写成 %XX。放不下返回 false。 */
bool wl_url_encode(const char *in, char *out, size_t cap);
/* 拼 /api/device/next 的查询串（不带问号）。放不下返回 false。 */
bool wl_next_query(char *out, size_t cap, const wl_report_t *r);
/* main.c 里查询串和整条地址的缓冲大小（服务端地址最多 100 个字符）；单元测试按最坏情况核对放得下 */
#define WL_QUERY_CAP 400
#define WL_URL_CAP 512

/* ---- 最近几次醒来（hist） ----
 * 规则只有一句：hist = 这次之前最近几次醒来，旧的在前，最多 127 个字符；一条没有秒数就是没收尾（被切电或重启）。
 * 每条形如 0712a-none-4：开头 HHMM 是醒来时刻，后面一个字母是怎么醒的（a 闹钟、k 短按、L 按住、o 其他），
 * 再接 "-" 和这次走到哪（收尾时是结果），收尾了再接 "-" 和醒了几秒。条目之间用 '.' 隔开。 */
#define WL_HIST_CAP 128
/* 把 item 用 '.' 接到 h 末尾（cap 含结尾的 0）；放不下就从前面整条丢掉最旧的。
 * item 里字母数字和 '-' 以外的字符一律换成 '-'（比如 cap:next 记成 cap-next），所以 URL 编码后长度不变。 */
void wl_hist_add(char *h, size_t cap, const char *item);

/* ---- 温湿度（SHTC3，0.2.3 起） ----
 * 板上的 SHTC3 在 I2C 0x70，和电源芯片、时钟芯片同一条总线。醒来先读一次（刷屏、连 Wi-Fi 之前，板子还凉），
 * 读法按 Sensirion 数据手册：唤醒 0x3517 → 量一次（普通模式、先温度、不拉住时钟）0x7866 → 等 15ms → 读 6 字节 → 睡 0xB098。
 * 6 字节是 温度高、温度低、CRC、湿度高、湿度低、CRC；CRC-8 多项式 0x31、初值 0xFF。 */
uint8_t wl_crc8_sensirion(const uint8_t *d, size_t n);
/* 两个 CRC 都对才算读到：tc = 温度×10（℃，四舍五入），rh = 相对湿度（%，取整，最多 100）。 */
bool wl_shtc3_parse(const uint8_t raw[6], int *tc, int *rh);

/* ---- 其他 ---- */
int wl_median3(int a, int b, int c);
uint32_t wl_crc32(uint32_t crc, const void *data, size_t len);   /* 第一次传 0 */

/* ---- 存在 nvs 里的小状态 ---- */
typedef struct {
    bool dirty;             /* 屏上不一定是图槽里那张（贴了底条，或上次刷屏没收尾），下次要带 dirty=1、全刷 */
    bool bar;               /* 屏上贴着底条（失败期间只贴一次）；整屏重画后清零 */
    bool failing;           /* 正在失败退避 */
    wl_secs_t first_fail;   /* 第一次失败的时刻 */
    uint32_t awake_ms;      /* 上次醒着多久，下次上报 */
    char fail[24];          /* 上次失败卡在哪一步，下次上报；没有就是空串 */
    uint8_t channel;        /* 上次连上的 Wi-Fi 信道，0 = 不知道 */
    uint8_t bssid[6];       /* 上次连上的路由器地址 */
} wl_state_t;
#define WL_STATE_BYTES 52
void wl_state_pack(const wl_state_t *s, uint8_t out[WL_STATE_BYTES]);
/* 版本或校验码不对返回 false，*s 清零（当作什么都没记） */
bool wl_state_unpack(const uint8_t *in, size_t len, wl_state_t *s);

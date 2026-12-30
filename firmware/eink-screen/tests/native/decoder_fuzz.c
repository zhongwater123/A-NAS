/* 两个手写二进制解码的 fuzz 测试：nvs 里的小状态（wl_state_unpack）和 Flash 图槽（ss_load）。
 *
 * 输入先按结构摆好，再按输入里的开关位把版本、标记、长度、校验码改对，这样变异过的数据能过校验，
 * 走到真正读字段的地方，而不是每次都停在 CRC 那一步。每次都对照一个独立写的判断检查结果。
 *
 * 两种跑法：
 *   - 平时：test_network_native.py 编出 main()，用固定种子生成几十万份输入，带 AddressSanitizer + UBSan 跑完。
 *   - 想跑久一点：clang -DEINK_LIBFUZZER -fsanitize=fuzzer,address,undefined -Idevice/main \
 *       tests/native/decoder_fuzz.c device/main/wake_logic.c device/main/slot_store.c -o decoder-fuzz && ./decoder-fuzz
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "slot_store.h"
#include "wake_logic.h"

#define REQUIRE(x)                                                         \
    do {                                                                   \
        if (!(x)) {                                                        \
            fprintf(stderr, "%s:%d: %s 不成立\n", __FILE__, __LINE__, #x); \
            abort();                                                       \
        }                                                                  \
    } while (0)

static void put32(uint8_t *p, uint32_t v)
{
    for (int i = 0; i < 4; i++) p[i] = (uint8_t)(v >> (8 * i));
}

static uint32_t get32(const uint8_t *p)
{
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

static bool same_state(const wl_state_t *a, const wl_state_t *b)
{
    return a->dirty == b->dirty && a->failing == b->failing && a->bar == b->bar && a->first_fail == b->first_fail &&
           a->awake_ms == b->awake_ms && !strcmp(a->fail, b->fail) && a->channel == b->channel &&
           !memcmp(a->bssid, b->bssid, 6);
}

/* ---- nvs 小状态：输入第 1 个字节是开关，后面最多 52 个字节是存的内容 ----
 * bit0 把版本改成 1，bit1 把失败步骤的最后一个字节改成 0，bit2 重算 CRC，bit3 截掉一段（长度不对）。 */
static void fuzz_state(const uint8_t *d, size_t n)
{
    uint8_t flags = n ? d[0] : 0, in[WL_STATE_BYTES] = {0};
    size_t len = n > 1 ? n - 1 : 0;
    if (len > WL_STATE_BYTES) len = WL_STATE_BYTES;
    memcpy(in, d + (n ? 1 : 0), len);
    if (!(flags & 8)) len = WL_STATE_BYTES;
    if (flags & 1) in[0] = 1;
    if (flags & 2) in[37] = 0;
    if (flags & 4) put32(in + 48, wl_crc32(0, in, 48));

    wl_state_t s;
    memset(&s, 0x5A, sizeof(s));
    bool ok = wl_state_unpack(in, len, &s);
    /* 独立的判断：长度、版本、CRC、失败步骤以 0 结尾，四样都对才收 */
    bool want = len == WL_STATE_BYTES && in[0] == 1 && get32(in + 48) == wl_crc32(0, in, 48) && in[37] == 0;
    REQUIRE(ok == want);
    if (!ok) {
        wl_state_t zero;
        memset(&zero, 0, sizeof(zero));
        REQUIRE(!memcmp(&s, &zero, sizeof(s)));   /* 读不出来就当什么都没记，不留半截 */
        return;
    }
    REQUIRE(memchr(s.fail, 0, sizeof(s.fail)) != NULL);   /* 失败步骤一定以 0 结尾，上报时不会读过头 */
    REQUIRE(s.dirty == (in[1] & 1) && s.failing == ((in[1] & 2) != 0) && s.bar == ((in[1] & 4) != 0));
    REQUIRE(s.awake_ms == get32(in + 10) && s.channel == in[38] && !memcmp(s.bssid, in + 39, 6));
    /* 读出来的再存、再读，得到同样的状态 */
    uint8_t again[WL_STATE_BYTES];
    wl_state_t t;
    wl_state_pack(&s, again);
    REQUIRE(wl_state_unpack(again, sizeof(again), &t) && same_state(&s, &t));
}

/* ---- 图槽：一块小 Flash，2–8 个槽，每槽 4KB，正文 64 字节 ----
 * 输入第 1 个字节定几个槽；之后每个槽取 1 个开关字节 + 32 字节头 + 64 字节正文。
 * 开关 bit0 写对标记，bit1 写对长度，bit2 重算校验码，bit3 这个槽保持擦除后的样子（全 0xFF）。 */
#define SLOT 0x1000
#define BODY 64
static uint8_t mem[8 * SLOT];

static int m_read(void *ctx, uint32_t off, void *buf, size_t len)
{
    (void)ctx;
    REQUIRE(off <= sizeof(mem) && len <= sizeof(mem) - off);   /* 解码不许读出这块 Flash */
    memcpy(buf, mem + off, len);
    return 0;
}

static int m_erase(void *ctx, uint32_t off, size_t len)
{
    (void)ctx;
    REQUIRE(off % SLOT == 0 && len % SLOT == 0 && off + len <= sizeof(mem));
    memset(mem + off, 0xFF, len);
    return 0;
}

static int m_write(void *ctx, uint32_t off, const void *buf, size_t len)
{
    (void)ctx;
    REQUIRE(off + len <= sizeof(mem));
    for (size_t i = 0; i < len; i++) mem[off + i] &= ((const uint8_t *)buf)[i];
    return 0;
}

static const ss_flash_t MF = {m_read, m_erase, m_write, NULL};

/* 独立算一份记录的校验码：编号、长度、附注、正文 */
static uint32_t record_crc(const uint8_t *slot)
{
    uint8_t b[8 + SS_META];
    memcpy(b, slot + 4, 8);
    memcpy(b + 8, slot + 16, SS_META);
    return wl_crc32(wl_crc32(0, b, sizeof(b)), slot + SS_HEADER, BODY);
}

static void fuzz_slots(const uint8_t *d, size_t n)
{
    ss_ring_t r = {0, SLOT, 2 + (n ? d[0] : 0) % 7, BODY};
    size_t at = 1;
    memset(mem, 0xFF, sizeof(mem));
    for (int i = 0; i < r.slots; i++) {
        uint8_t flags = at < n ? d[at] : 8, *slot = mem + i * SLOT;
        at++;
        size_t take = n > at ? n - at : 0;
        if (take > SS_HEADER + BODY) take = SS_HEADER + BODY;
        if (!(flags & 8)) memcpy(slot, d + at, take);
        at += take;
        if (flags & 1) put32(slot, 0x31494B45u);
        if (flags & 2) put32(slot + 8, BODY);
        if (flags & 4) put32(slot + 12, record_crc(slot));
    }

    /* 独立的判断：标记、长度、校验码都对的槽里，编号最大的那份；编号一样取前面的槽 */
    int best = -1;
    for (int i = 0; i < r.slots; i++) {
        const uint8_t *slot = mem + i * SLOT;
        if (get32(slot) != 0x31494B45u || get32(slot + 8) != BODY || get32(slot + 12) != record_crc(slot)) continue;
        if (best < 0 || get32(slot + 4) > get32(mem + best * SLOT + 4)) best = i;
    }

    uint8_t got[BODY];
    char meta[SS_META + 1];
    memset(meta, 0x5A, sizeof(meta));
    bool ok = ss_load(&MF, &r, got, meta);
    REQUIRE(ok == (best >= 0));
    if (ok) {
        const uint8_t *slot = mem + best * SLOT;
        REQUIRE(!memcmp(got, slot + SS_HEADER, BODY));
        REQUIRE(!memcmp(meta, slot + 16, SS_META) && meta[SS_META] == 0);   /* 附注 16 字节没有 0 也照样以 0 结尾 */
    }

    /* 不管 Flash 里原来是什么，存一份新的之后读出来的就是它。
     * 编号是 32 位的，已经到顶（0xFFFFFFFF）的不算：一天刷一百次也要一亿年才到，只有随机内容碰巧校验对才会出现。 */
    if (ok && get32(mem + best * SLOT + 4) == UINT32_MAX) return;
    uint8_t body[BODY];
    for (int i = 0; i < BODY; i++) body[i] = (uint8_t)(i * 13 + (n ? d[n - 1] : 0));
    REQUIRE(ss_save(&MF, &r, body, "00000000000000ab"));
    REQUIRE(ss_load(&MF, &r, got, meta) && !memcmp(got, body, BODY) && !strcmp(meta, "00000000000000ab"));
    /* 新的存进去，原来那份最新的还在（不能写它）：存图中途断电时还能退回它 */
    if (ok) {
        const uint8_t *slot = mem + best * SLOT;
        REQUIRE(get32(slot) == 0x31494B45u && get32(slot + 12) == record_crc(slot));
    }
}

int LLVMFuzzerTestOneInput(const uint8_t *d, size_t n)
{
    if (n && (d[0] & 0x80))
        fuzz_slots(d + 1, n - 1);
    else
        fuzz_state(n ? d + 1 : d, n ? n - 1 : 0);
    return 0;
}

#ifndef EINK_LIBFUZZER
/* 固定种子的 xorshift：每次跑的输入都一样，出了错能复现 */
static uint64_t rng = 0x9E3779B97F4A7C15ull;
static uint8_t next8(void)
{
    rng ^= rng << 13;
    rng ^= rng >> 7;
    rng ^= rng << 17;
    return (uint8_t)rng;
}

int main(void)
{
    static uint8_t buf[1 + 1 + 8 * (1 + SS_HEADER + BODY)];
    int states = 0, slots = 0;
    for (int k = 0; k < 300000; k++) {
        size_t n = 1 + next8() % (2 + WL_STATE_BYTES);
        for (size_t i = 0; i < n; i++) buf[i] = next8();
        buf[0] &= 0x7F;
        if (k % 4) buf[1] |= 7;   /* 四份里三份把版本、CRC 改对，走到读字段那一步 */
        LLVMFuzzerTestOneInput(buf, n);
        states++;
    }
    for (int k = 0; k < 40000; k++) {
        size_t n = 2 + next8() % 7 * (1 + SS_HEADER + BODY) + next8() % (1 + SS_HEADER + BODY);
        if (n > sizeof(buf)) n = sizeof(buf);
        for (size_t i = 0; i < n; i++) buf[i] = next8();
        buf[0] |= 0x80;
        /* 编号只取几个小值和到顶的值，让几个槽常常撞编号、比大小 */
        for (size_t at = 2; at + 1 + SS_HEADER <= n; at += 1 + SS_HEADER + BODY) {
            if (k % 3) buf[at] = (uint8_t)((buf[at] & ~8) | 7);
            uint32_t seq = next8() % 5 == 0 ? UINT32_MAX : next8() % 4;
            put32(buf + at + 1 + 4, seq);
        }
        LLVMFuzzerTestOneInput(buf, n);
        slots++;
    }
    printf("decoder fuzz: state=%d slots=%d\n", states, slots);
    return 0;
}
#endif

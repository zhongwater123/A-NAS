#include "slot_store.h"

#include <string.h>

#include "wake_logic.h"

#define MAGIC 0x31494B45u   /* "EKI1"，小端写入 */

typedef struct {
    uint32_t magic, seq, len, crc;
    char meta[SS_META];
} head_t;

static uint32_t rd32(const uint8_t *p)
{
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

static void wr32(uint8_t *p, uint32_t v)
{
    for (int i = 0; i < 4; i++) p[i] = (uint8_t)(v >> (8 * i));
}

static bool read_head(const ss_flash_t *f, uint32_t off, head_t *h)
{
    uint8_t b[SS_HEADER];
    if (f->read(f->ctx, off, b, sizeof(b))) return false;
    h->magic = rd32(b);
    h->seq = rd32(b + 4);
    h->len = rd32(b + 8);
    h->crc = rd32(b + 12);
    memcpy(h->meta, b + 16, SS_META);
    return true;
}

/* 校验码盖住编号、长度、附注和正文 */
static uint32_t head_crc(const head_t *h)
{
    uint8_t b[8 + SS_META];
    wr32(b, h->seq);
    wr32(b + 4, h->len);
    memcpy(b + 8, h->meta, SS_META);
    return wl_crc32(0, b, sizeof(b));
}

/* 这个槽是不是一份完整的好记录。buf 不为 NULL 时正文读进 buf，否则用小块缓冲边读边算。 */
static bool slot_ok(const ss_flash_t *f, const ss_ring_t *r, int i, head_t *h, void *buf)
{
    uint32_t off = r->base + (uint32_t)i * r->slot_size;
    if (!read_head(f, off, h) || h->magic != MAGIC || h->len != r->len) return false;
    uint32_t crc = head_crc(h);
    if (buf) {
        if (f->read(f->ctx, off + SS_HEADER, buf, r->len)) return false;
        crc = wl_crc32(crc, buf, r->len);
    } else {
        uint8_t tmp[256];
        for (uint32_t done = 0; done < r->len;) {
            uint32_t n = r->len - done < sizeof(tmp) ? r->len - done : sizeof(tmp);
            if (f->read(f->ctx, off + SS_HEADER + done, tmp, n)) return false;
            crc = wl_crc32(crc, tmp, n);
            done += n;
        }
    }
    return crc == h->crc;
}

bool ss_load(const ss_flash_t *f, const ss_ring_t *r, void *buf, char *meta)
{
    /* 按编号从大到小试，第一份好的就是最新的 */
    head_t h[8];
    bool tried[8] = {0};
    if (r->slots < 1 || r->slots > 8) return false;
    for (int i = 0; i < r->slots; i++) {
        if (!read_head(f, r->base + (uint32_t)i * r->slot_size, &h[i]) || h[i].magic != MAGIC) tried[i] = true;
    }
    for (;;) {
        int best = -1;
        for (int i = 0; i < r->slots; i++) {
            if (!tried[i] && (best < 0 || h[i].seq > h[best].seq)) best = i;
        }
        if (best < 0) return false;
        tried[best] = true;
        head_t ok;
        if (slot_ok(f, r, best, &ok, buf)) {
            memcpy(meta, ok.meta, SS_META);
            meta[SS_META] = '\0';
            return true;
        }
    }
}

bool ss_save(const ss_flash_t *f, const ss_ring_t *r, const void *buf, const char *meta)
{
    if (r->slots < 2 || r->slots > 8 || SS_HEADER + r->len > r->slot_size) return false;
    /* 找最新的好记录：不能写它；其余槽里先挑坏的，再挑编号最小的。key：坏的是 0，好的是编号 + 1 */
    uint64_t key[8];
    int newest = -1, target = -1;
    for (int i = 0; i < r->slots; i++) {
        head_t h;
        key[i] = slot_ok(f, r, i, &h, NULL) ? (uint64_t)h.seq + 1 : 0;
        if (key[i] && (newest < 0 || key[i] > key[newest])) newest = i;
    }
    for (int i = 0; i < r->slots; i++) {
        if (i != newest && (target < 0 || key[i] < key[target])) target = i;
    }
    uint32_t newest_seq = newest < 0 ? 0 : (uint32_t)(key[newest] - 1);

    head_t h = {MAGIC, newest_seq + 1, r->len, 0, {0}};
    for (int i = 0; meta && i < SS_META && meta[i]; i++) h.meta[i] = meta[i];
    h.crc = wl_crc32(head_crc(&h), buf, r->len);

    uint8_t b[SS_HEADER];
    wr32(b, h.magic);
    wr32(b + 4, h.seq);
    wr32(b + 8, h.len);
    wr32(b + 12, h.crc);
    memcpy(b + 16, h.meta, SS_META);

    uint32_t off = r->base + (uint32_t)target * r->slot_size;
    return !f->erase(f->ctx, off, r->slot_size) && !f->write(f->ctx, off + SS_HEADER, buf, r->len) &&
           !f->write(f->ctx, off + 4, b + 4, SS_HEADER - 4) && !f->write(f->ctx, off, b, 4);
}

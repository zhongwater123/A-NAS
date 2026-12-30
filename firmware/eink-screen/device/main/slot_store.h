/* 图槽：在 Flash 的一块地方轮流写几份同样长的记录，读的时候取校验码对、编号最大的那份。
 * 写到一半断电，那一份校验不过，读出来的还是上一份。纯 C，不碰 ESP-IDF：Flash 读写由调用方传进来，
 * 设备上接 screen 分区（esp_partition_*），电脑上的单元测试接一块内存。
 *
 * 每份记录：32 字节头（标记、编号、长度、校验码、16 字节附注）+ 正文。附注存图的编号（X-Content-Hash）。 */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    int (*read)(void *ctx, uint32_t off, void *buf, size_t len);         /* 成功返回 0 */
    int (*erase)(void *ctx, uint32_t off, size_t len);                   /* off、len 都是 4KB 的整数倍 */
    int (*write)(void *ctx, uint32_t off, const void *buf, size_t len);
    void *ctx;
} ss_flash_t;

typedef struct {
    uint32_t base;        /* 第一个槽的位置，4KB 对齐 */
    uint32_t slot_size;   /* 每个槽多大，4KB 的整数倍，要放得下 32 字节头 + 正文 */
    int slots;            /* 几个槽轮流写（2–8） */
    uint32_t len;         /* 正文多长 */
} ss_ring_t;

#define SS_HEADER 32
#define SS_META 16

/* 读出最新的一份好记录：正文放进 buf（len 字节），附注放进 meta（SS_META + 1 字节，以 0 结尾）。没有就返回 false。 */
bool ss_load(const ss_flash_t *f, const ss_ring_t *r, void *buf, char *meta);

/* 写一份新记录：写到"最新那份好记录"以外最旧的槽，先擦、再写正文、最后写头（标记放在最后写）。 */
bool ss_save(const ss_flash_t *f, const ss_ring_t *r, const void *buf, const char *meta);

#pragma once
#include <stdbool.h>
#include <stddef.h>

typedef struct {
    bool full;       /* action=full */
    bool partial;    /* action=partial（只在 allow_partial 时认） */
    char bin[256];   /* full、partial 时要拉的图 */
    char bar[32];    /* 底条的地址：服务端给的，没给时是 A-NAS 的 /api/v1/eink/screen-bar.bin */
    char reason[128];
    char server_time[40];
    char next_at[40];
} device_reply_t;

/* 只认 none、full，allow_partial 时再加 partial；要拉的图只认同一台服务端上的 /screen.bin 或 /api/v1/eink/screen.bin（A-NAS），
 * 底条只认 /screen-bar.bin 或 /api/v1/eink/screen-bar.bin，给了别的算看不懂。
 * allow_partial=false 时和 0.2.0-s3 一样：答 partial 算看不懂。 */
bool device_parse_reply(const char *json, size_t len, bool allow_partial, device_reply_t *out);
bool device_valid_hash(const char *hash);
bool device_valid_shown(const char *shown);

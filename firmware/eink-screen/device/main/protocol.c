#include "protocol.h"
#include <ctype.h>
#include <string.h>
#include "cJSON.h"

bool device_valid_hash(const char *h)
{
    if (!h || strlen(h) != 16) return false;
    for (int i = 0; i < 16; i++)
        if (!((h[i] >= '0' && h[i] <= '9') || (h[i] >= 'a' && h[i] <= 'f'))) return false;
    return true;
}

static void optional(cJSON *r, const char *key, char *out, size_t cap)
{
    const char *s = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(r, key));
    if (s) { strncpy(out, s, cap - 1); out[cap - 1] = 0; }
}

bool device_valid_shown(const char *s)
{
    if (!s || strlen(s) != 19 || strcmp(s + 16, ":bw")) return false;
    char h[17];
    memcpy(h, s, 16); h[16] = 0;
    return device_valid_hash(h);
}

bool device_parse_reply(const char *json, size_t len, bool allow_partial, device_reply_t *out)
{
    memset(out, 0, sizeof(*out));
    if (!json || !len || len > 2047 || memchr(json, 0, len)) return false;
    /* Bound recursion before cJSON touches the ESP32 task's small stack. */
    int depth = 0;
    bool quoted = false, escaped = false;
    for (size_t i = 0; i < len; i++) {
        char c = json[i];
        if (quoted) {
            if (escaped) escaped = false;
            else if (c == '\\') escaped = true;
            else if (c == '"') quoted = false;
        } else if (c == '"') quoted = true;
        else if (c == '{' || c == '[') { if (++depth > 16) return false; }
        else if (c == '}' || c == ']') { if (--depth < 0) return false; }
    }
    /* cJSON strings are NUL-terminated, so reject escaped NUL instead of truncating fields. */
    for (size_t i = 0; i + 6 <= len; i++)
        if (!memcmp(json + i, "\\u0000", 6)) return false;
    const char *end = NULL;
    cJSON *r = cJSON_ParseWithLengthOpts(json, len, &end, false);
    bool ok = false;
    if (!cJSON_IsObject(r)) goto done;
    int actions = 0, bins = 0, bars = 0;
    for (cJSON *field = r->child; field; field = field->next) {
        if (!strcmp(field->string, "action")) actions++;
        if (!strcmp(field->string, "bin")) bins++;
        if (!strcmp(field->string, "bar")) bars++;
    }
    if (actions != 1 || bins > 1 || bars > 1) goto done;
    while (end < json + len && isspace((unsigned char)*end)) end++;
    if (end != json + len) goto done;
    /* 底条：原型和 A-NAS（#682）各一条固定路径，不带查询串 */
    cJSON *bar_item = cJSON_GetObjectItemCaseSensitive(r, "bar");
    const char *bar = bar_item ? cJSON_GetStringValue(bar_item) : "/api/v1/eink/screen-bar.bin";
    if (!bar || (strcmp(bar, "/screen-bar.bin") && strcmp(bar, "/api/v1/eink/screen-bar.bin"))) goto done;
    strcpy(out->bar, bar);
    const char *action = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(r, "action"));
    if (!action) goto done;
    if (strcmp(action, "none") == 0) { ok = true; goto fields; }
    bool partial = allow_partial && strcmp(action, "partial") == 0;
    if (strcmp(action, "full") != 0 && !partial) goto done;
    const char *bin = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(r, "bin"));
    if (!bin || strlen(bin) >= sizeof(out->bin)) goto done;
    size_t pre = !strncmp(bin, "/screen.bin", 11) ? 11 : !strncmp(bin, "/api/v1/eink/screen.bin", 23) ? 23 : 0;
    if (!pre || (bin[pre] != 0 && bin[pre] != '?')) goto done;
    for (const unsigned char *p = (const unsigned char *)bin; *p; p++)
        if (!isalnum(*p) && !strchr("/._-?=&%", *p)) goto done;
    strcpy(out->bin, bin);
    out->full = !partial;
    out->partial = partial;
    ok = true;
fields:
    optional(r, "reason", out->reason, sizeof(out->reason));
    optional(r, "server_time", out->server_time, sizeof(out->server_time));
    optional(r, "next_at", out->next_at, sizeof(out->next_at));
done:
    cJSON_Delete(r);
    return ok;
}

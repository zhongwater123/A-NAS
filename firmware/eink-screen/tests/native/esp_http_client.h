#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#define HTTP_EVENT_ON_HEADER 1
typedef void *esp_http_client_handle_t;
typedef struct {int event_id; void *user_data; const char *header_key,*header_value;} esp_http_client_event_t;
typedef struct {const char *url;esp_err_t (*event_handler)(esp_http_client_event_t*);void *user_data;int timeout_ms;bool disable_auto_redirect;esp_err_t (*crt_bundle_attach)(void *conf);} esp_http_client_config_t;
esp_http_client_handle_t esp_http_client_init(const esp_http_client_config_t*);
esp_err_t esp_http_client_set_header(esp_http_client_handle_t,const char*,const char*);
esp_err_t esp_http_client_set_timeout_ms(esp_http_client_handle_t,int);
esp_err_t esp_http_client_open(esp_http_client_handle_t,int);
int64_t esp_http_client_fetch_headers(esp_http_client_handle_t);
int esp_http_client_get_status_code(esp_http_client_handle_t);
int esp_http_client_get_socket(esp_http_client_handle_t);
int esp_http_client_read(esp_http_client_handle_t,char*,int);
bool esp_http_client_is_complete_data_received(esp_http_client_handle_t);
esp_err_t esp_http_client_close(esp_http_client_handle_t);
esp_err_t esp_http_client_cleanup(esp_http_client_handle_t);

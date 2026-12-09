#include <assert.h>
#include <stdio.h>
#include <string.h>
static unsigned bits;static int connects,disconnects,stops,ap_error,start_gets_ip,connect_gets_ip,initializations;
static unsigned char saved_ssid[32];static unsigned char saved_bssid[6];static int saved_channel,saved_bssid_set;
/* Include actual event callbacks to test the disconnect/ready race without RF simulation. */
#include "../../device/main/net.c"
void esp_log_level_set(const char*x,int y){}
int esp_netif_init(void){return 0;}esp_netif_t*esp_netif_create_default_wifi_sta(void){return &bits;}
int esp_event_loop_create_default(void){return 0;}
int esp_event_handler_register(esp_event_base_t a,int32_t b,void(*c)(void*,esp_event_base_t,int32_t,void*),void*d){return 0;}
int esp_wifi_connect(void){connects++;if(connect_gets_ip)bits|=GOT_IP;return 0;}int esp_wifi_init(const wifi_init_config_t*c){initializations++;return 0;}
int esp_wifi_disconnect(void){disconnects++;return 0;}int esp_wifi_stop(void){stops++;return 0;}
int esp_wifi_set_storage(int a){return 0;}int esp_wifi_set_mode(int a){return 0;}
int esp_wifi_set_config(int a,const wifi_config_t*c){memcpy(saved_ssid,c->sta.ssid,32);memcpy(saved_bssid,c->sta.bssid,6);
 saved_channel=c->sta.channel;saved_bssid_set=c->sta.bssid_set;return 0;}
int esp_wifi_start(void){if(start_gets_ip)bits|=GOT_IP;return 0;}
int esp_wifi_sta_get_ap_info(wifi_ap_record_t*a){a->rssi=-42;a->primary=6;memcpy(a->bssid,"\x11\x22\x33\x44\x55\x66",6);return ap_error;}
EventGroupHandle_t xEventGroupCreate(void){bits=0;return &bits;}
unsigned xEventGroupSetBits(EventGroupHandle_t a,unsigned b){return *a|=b;}
unsigned xEventGroupClearBits(EventGroupHandle_t a,unsigned b){unsigned old=*a;*a&=~b;return old;}
unsigned xEventGroupWaitBits(EventGroupHandle_t a,unsigned b,int c,int d,unsigned e){return *a;}
int main(void){int rssi=0,checks=0;
 assert(net_wifi_connect("12345678901234567890123456789012","synthetic",NULL,20,&rssi)==ESP_ERR_TIMEOUT);checks++;
 assert(!memcmp(saved_ssid,"12345678901234567890123456789012",32));checks++;
 assert(saved_channel==0&&!saved_bssid_set&&disconnects==0);checks++;   /* no hint: plain scan, as in 0.1.3 */
 on_wifi(NULL,WIFI_EVENT,WIFI_EVENT_STA_START,NULL);assert(connects==1);checks++;
 ip_event_got_ip_t ip={0};on_wifi(NULL,IP_EVENT,IP_EVENT_STA_GOT_IP,&ip);assert(net_wifi_wait(1,&rssi)==0&&rssi==-42);checks++;
 wifi_event_sta_disconnected_t d={201};on_wifi(NULL,WIFI_EVENT,WIFI_EVENT_STA_DISCONNECTED,&d);assert(bits==0&&connects==2);checks++;
 assert(net_wifi_wait(1,&rssi)==ESP_ERR_TIMEOUT);checks++;
 on_wifi(NULL,IP_EVENT,IP_EVENT_STA_GOT_IP,&ip);ap_error=-42;assert(net_wifi_wait(1,&rssi)==-42&&rssi==0);checks++;
 ap_error=0;assert(net_wifi_wait(1,&rssi)==0&&rssi==-42);checks++;
 /* remembered channel/BSSID: fast path connects on the hinted AP, no fallback */
 net_ap_t hint={11,{1,2,3,4,5,6}},got;
 start_gets_ip=1;rssi=0;
 assert(net_wifi_connect("home","synthetic",&hint,10000,&rssi)==ESP_OK&&rssi==-42);checks++;
 assert(saved_channel==11&&saved_bssid_set&&!memcmp(saved_bssid,hint.bssid,6)&&disconnects==0);checks++;
 assert(net_wifi_fast());checks++;   /* the log says 快连 only here */
 /* hinted AP gone (router moved channel): drop the hint and scan all channels with the remaining time */
 start_gets_ip=0;int c0=connects;
 assert(net_wifi_connect("home","synthetic",&hint,10000,&rssi)==ESP_ERR_TIMEOUT);checks++;
 assert(disconnects==1&&saved_channel==0&&!saved_bssid_set&&connects==c0+1&&!s_hold);checks++;
 /* channel 0 means unknown: no fast path */
 net_ap_t none={0};assert(net_wifi_connect("home","synthetic",&none,20,&rssi)==ESP_ERR_TIMEOUT&&disconnects==1);checks++;
 /* hint missed, full-channel scan connects: connected, but not 快连 (seen on the board 2026-11-20) */
 connect_gets_ip=1;assert(net_wifi_connect("home","synthetic",&hint,10000,&rssi)==ESP_OK&&disconnects==2&&!net_wifi_fast());checks++;
 connect_gets_ip=0;
 /* no saved channel, plain scan connects: not 快连 either */
 start_gets_ip=1;assert(net_wifi_connect("home","synthetic",&none,10000,&rssi)==ESP_OK&&!net_wifi_fast());start_gets_ip=0;checks++;
 assert(net_wifi_ap(&got)==ESP_OK&&got.channel==6&&!memcmp(got.bssid,"\x11\x22\x33\x44\x55\x66",6));checks++;
 ap_error=-1;assert(net_wifi_ap(&got)!=ESP_OK&&got.channel==0);ap_error=0;checks++;
 /* turning Wi-Fi off must not trigger a reconnect from the disconnect event */
 c0=connects;net_wifi_off();on_wifi(NULL,WIFI_EVENT,WIFI_EVENT_STA_DISCONNECTED,&d);assert(stops==1&&connects==c0);checks++;
 /* USB bench can finish a run and reconnect without restarting the chip. */
 bits=GOT_IP;
 assert(net_wifi_connect("home","synthetic",&none,20,&rssi)==ESP_ERR_TIMEOUT&&!(bits&GOT_IP)&&!s_hold);checks++;
 on_wifi(NULL,WIFI_EVENT,WIFI_EVENT_STA_START,NULL);assert(connects==c0+1&&initializations==1);checks++;
 on_wifi(NULL,IP_EVENT,IP_EVENT_STA_GOT_IP,&ip);assert(net_wifi_wait(1,&rssi)==ESP_OK&&rssi==-42);checks++;
 printf("wifi checks=%d; actual callbacks with stubbed ESP/RF APIs\n",checks);}

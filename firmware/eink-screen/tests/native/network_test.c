#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <stdint.h>
#include <stdlib.h>
#include "protocol.h"
#include "net.h"
#include "esp_http_client.h"
#include "esp_timer.h"
#include "freertos/semphr.h"
static int checks;
#define CHECK(x) do {assert(x);checks++;} while(0)
static esp_http_client_config_t config;
static struct {int code,size,pos,chunk,header_mode,read_error;int64_t cl,clock,read_cost,header_cost;bool complete,shutdown;} g;
struct native_timer {esp_timer_create_args_t args;int64_t at;bool armed;};
static esp_timer_handle_t timer;
SemaphoreHandle_t xSemaphoreCreateBinary(void){return calloc(1,sizeof(bool));}
int xSemaphoreGive(SemaphoreHandle_t s){*s=true;return 1;}
int xSemaphoreTake(SemaphoreHandle_t s,unsigned ticks){CHECK(*s);*s=false;return 1;}
void vSemaphoreDelete(SemaphoreHandle_t s){free(s);}
int shutdown(int fd,int how){CHECK(fd==42&&how==2);g.shutdown=true;return 0;}
esp_err_t esp_timer_create(const esp_timer_create_args_t *a,esp_timer_handle_t *out){timer=calloc(1,sizeof(*timer));timer->args=*a;*out=timer;return 0;}
esp_err_t esp_timer_start_once(esp_timer_handle_t t,uint64_t us){t->at=g.clock+us;t->armed=true;return 0;}
esp_err_t esp_timer_stop(esp_timer_handle_t t){if(!t->armed)return -1;t->armed=false;return 0;}
esp_err_t esp_timer_delete(esp_timer_handle_t t){free(t);timer=NULL;return 0;}
static bool advance(int64_t us){
 if(timer&&timer->armed&&g.clock+us>=timer->at){g.clock=timer->at;timer->armed=false;timer->args.callback(timer->args.arg);return false;}
 g.clock+=us;return true;
}
int64_t esp_timer_get_time(void){return g.clock;}
esp_err_t esp_crt_bundle_attach(void *conf){return 0;}
/* 0.2.6：每个请求都挂上证书包（https:// 时校验证书，http:// 时不起作用），绝不跳过校验 */
esp_http_client_handle_t esp_http_client_init(const esp_http_client_config_t *c){config=*c;CHECK(c->disable_auto_redirect);CHECK(c->crt_bundle_attach==esp_crt_bundle_attach);return &g;}
int esp_http_client_set_header(void*h,const char*k,const char*v){CHECK(strcmp(k,"Authorization")==0);CHECK(strncmp(v,"Bearer ",7)==0);return 0;}
int esp_http_client_set_timeout_ms(void*h,int ms){CHECK(ms>0&&ms<=10000);return 0;}
int esp_http_client_open(void*h,int n){return 0;}
int64_t esp_http_client_fetch_headers(void*h){
 if(!advance(g.header_cost))return -1;
 const char *values[]={"0123456789abcdef","bad","0123456789abcdef0123456789abcdef"};
 if(g.header_mode){esp_http_client_event_t e={1,config.user_data,"X-Content-Hash",values[g.header_mode==2?1:g.header_mode==3?2:0]};config.event_handler(&e);if(g.header_mode==4)config.event_handler(&e);}
 return g.cl;
}
int esp_http_client_get_status_code(void*h){return g.code;}
int esp_http_client_get_socket(void*h){return 42;}
int esp_http_client_read(void*h,char*b,int n){if(!advance(g.read_cost))return -1;if(g.pos>=g.size)return g.read_error?-1:0;int k=g.size-g.pos;if(k>n)k=n;if(g.chunk&&k>g.chunk)k=g.chunk;memset(b,0xff,k);g.pos+=k;return k;}
bool esp_http_client_is_complete_data_received(void*h){return g.complete&&g.pos==g.size;}
int esp_http_client_close(void*h){return 0;}
int esp_http_client_cleanup(void*h){return 0;}
static void reset(void){memset(&g,0,sizeof(g));g.code=200;g.cl=g.size=48000;g.header_mode=1;g.complete=true;}
static int fetch_in(char *hash,int ms){static uint8_t b[48000];int n=-1;return net_get("http://example.test/screen.bin","synthetic",b,sizeof(b),&n,hash,80,ms);}
static int fetch(char *hash){return fetch_in(hash,10000);}
int main(void){
 device_reply_t r;
 const char *good="{\"action\":\"full\",\"bin\":\"/screen.bin?h=abc\"}";
 CHECK(device_parse_reply(good,strlen(good),false,&r)&&r.full);
 const char *bad[]={"", "{}", "null", "[]", "{bad", "{\"action\":4}","{\"action\":\"partial\",\"bin\":\"/screen.bin\"}","{\"action\":\"surprise\",\"bin\":\"/screen.bin\"}","{\"action\":\"full\"}","{\"action\":\"full\",\"bin\":null}","{\"action\":\"full\",\"bin\":\"http://other.test/screen.bin\"}","{\"action\":\"full\",\"bin\":\"/api/state\"}","{\"action\":\"full\",\"bin\":\"/screen.bin/../state\"}","{\"action\":\"none\"}garbage","{\"action\":\"none\\u0000full\"}"};
 for(size_t i=0;i<sizeof(bad)/sizeof(*bad);i++)CHECK(!device_parse_reply(bad[i],strlen(bad[i]),false,&r));
 const char *none="{\"action\":\"none\",\"future\":true} \n";CHECK(device_parse_reply(none,strlen(none),false,&r)&&!r.full);
 CHECK(device_valid_hash("0123456789abcdef"));CHECK(!device_valid_hash(NULL));CHECK(!device_valid_hash(""));CHECK(!device_valid_hash("0123456789ABCDEF"));CHECK(!device_valid_hash("0123456789abcdef0"));
 /* Seeded malformed-input exploration under the selected sanitizer; not a model/real-network test. */
 uint32_t seed=1234567;char fuzz[2048];for(int k=0;k<20000;k++){seed=seed*1664525u+1013904223u;size_t n=seed%sizeof(fuzz);for(size_t j=0;j<n;j++){seed=seed*1664525u+1013904223u;fuzz[j]=(char)(seed>>24);}device_parse_reply(fuzz,n,false,&r);}
 const char *dup="{\"action\":\"none\",\"action\":\"full\"}";CHECK(!device_parse_reply(dup,strlen(dup),false,&r));
 char nested[500];memset(nested,'[',200);memset(nested+200,']',200);CHECK(!device_parse_reply(nested,400,false,&r));
 /* 局刷开着（allow_partial）：partial 和 full 一样要带同一台服务端的 /screen.bin；别的照旧 */
 const char *part="{\"action\":\"partial\",\"bin\":\"/screen.bin?h=abc\",\"reason\":\"x\"}";
 CHECK(device_parse_reply(part,strlen(part),true,&r)&&r.partial&&!r.full&&!strcmp(r.bin,"/screen.bin?h=abc")&&!strcmp(r.reason,"x"));
 CHECK(device_parse_reply(good,strlen(good),true,&r)&&r.full&&!r.partial);
 CHECK(device_parse_reply(none,strlen(none),true,&r)&&!r.full&&!r.partial);
 const char *pbad[]={"{\"action\":\"partial\"}","{\"action\":\"partial\",\"bin\":\"http://other.test/screen.bin\"}","{\"action\":\"partial\",\"bin\":\"/api/state\"}","{\"action\":\"surprise\",\"bin\":\"/screen.bin\"}","{\"action\":\"partial\",\"action\":\"full\",\"bin\":\"/screen.bin\"}"};
 for(size_t i=0;i<sizeof(pbad)/sizeof(*pbad);i++)CHECK(!device_parse_reply(pbad[i],strlen(pbad[i]),true,&r));
 /* A-NAS 的路径（#682）：bin、bar 都认；没给 bar 时默认 A-NAS 的底条；别的 bar 算看不懂 */
 const char *nas="{\"action\":\"full\",\"bin\":\"/api/v1/eink/screen.bin?h=abc\",\"bar\":\"/api/v1/eink/screen-bar.bin\"}";
 CHECK(device_parse_reply(nas,strlen(nas),false,&r)&&r.full&&!strcmp(r.bin,"/api/v1/eink/screen.bin?h=abc")&&!strcmp(r.bar,"/api/v1/eink/screen-bar.bin"));
 const char *old="{\"action\":\"none\",\"bar\":\"/screen-bar.bin\"}";CHECK(device_parse_reply(old,strlen(old),false,&r)&&!strcmp(r.bar,"/screen-bar.bin"));
 CHECK(device_parse_reply(good,strlen(good),false,&r)&&!strcmp(r.bar,"/api/v1/eink/screen-bar.bin"));
 const char *nbad[]={"{\"action\":\"none\",\"bar\":\"/api/state\"}","{\"action\":\"none\",\"bar\":\"/screen-bar.bin?x=1\"}","{\"action\":\"none\",\"bar\":4}","{\"action\":\"none\",\"bar\":\"/screen-bar.bin\",\"bar\":\"/screen-bar.bin\"}","{\"action\":\"full\",\"bin\":\"/api/v1/eink/screen.binx\"}","{\"action\":\"full\",\"bin\":\"/api/v1/eink/../screen.bin\"}"};
 for(size_t i=0;i<sizeof(nbad)/sizeof(*nbad);i++)CHECK(!device_parse_reply(nbad[i],strlen(nbad[i]),false,&r));
 for(int k=0;k<20000;k++){seed=seed*1664525u+1013904223u;size_t n=seed%sizeof(fuzz);for(size_t j=0;j<n;j++){seed=seed*1664525u+1013904223u;fuzz[j]=(char)(seed>>24);}device_parse_reply(fuzz,n,true,&r);}
 CHECK(device_valid_shown("0123456789abcdef:bw"));CHECK(!device_valid_shown("0123456789abcdef:bwr"));CHECK(!device_valid_shown("%%%%%%%%%%%%%%%:bw"));CHECK(!device_valid_shown("bad"));
 char hash[80];reset();CHECK(fetch(hash)==200&&!strcmp(hash,"0123456789abcdef"));
 reset();g.chunk=701;CHECK(fetch(hash)==200);
 reset();g.cl=0;CHECK(fetch(hash)==200); /* complete chunked response */
 reset();g.cl=48001;CHECK(fetch(hash)<0&&hash[0]==0);
 reset();g.size=47999;g.complete=false;CHECK(fetch(hash)<0&&hash[0]==0);
 reset();g.cl=0;g.complete=false;CHECK(fetch(hash)<0&&hash[0]==0); /* missing terminal chunk */
 reset();g.cl=0;g.complete=false;g.read_error=true;CHECK(fetch(hash)<0);
 reset();g.cl=0;g.size=48001;CHECK(fetch(hash)<0);
 reset();g.header_mode=2;CHECK(fetch(hash)<0&&hash[0]==0);
 reset();g.header_mode=3;CHECK(fetch(hash)<0&&hash[0]==0);
 reset();g.header_mode=4;CHECK(fetch(hash)<0&&hash[0]==0);
 reset();g.cl=-1;CHECK(fetch(hash)<0);
 reset();g.chunk=2000;g.read_cost=1000000;CHECK(fetch(hash)<0&&g.clock<=10000000);
 /* One SDK call can internally fill the entire requested buffer while a peer
  * keeps sending. The independent socket deadline must interrupt that call. */
 reset();g.read_cost=24000000;CHECK(fetch(hash)<0&&g.shutdown&&g.clock==10000000);
 reset();g.header_cost=24000000;CHECK(fetch(hash)<0&&g.shutdown&&g.clock==10000000);
 /* A wake near its 30 s cap passes a smaller budget; anything above 10 s is still capped at the verified 10 s. */
 reset();g.read_cost=24000000;CHECK(fetch_in(hash,3000)<0&&g.shutdown&&g.clock==3000000);
 reset();g.header_cost=24000000;CHECK(fetch_in(hash,60000)<0&&g.shutdown&&g.clock==10000000);
 reset();CHECK(fetch_in(hash,0)==-1&&g.clock==0&&hash[0]==0);
 reset();CHECK(fetch_in(hash,3000)==200);
 /* https:// 地址照样走同一套：地址原样交给 SDK，证书包挂上 */
 {static uint8_t b[48000];int n=-1;reset();CHECK(net_get("https://nas.example.test:8443/api/v1/eink/screen.bin","synthetic",b,sizeof(b),&n,hash,80,10000)==200&&n==48000&&!strcmp(config.url,"https://nas.example.test:8443/api/v1/eink/screen.bin")&&config.crt_bundle_attach==esp_crt_bundle_attach);}
 for(int code=301;code<=503;code++){reset();g.code=code;CHECK(fetch(hash)==code&&g.pos==0);}
 printf("native checks=%d; malformed inputs=20000; sanitizer run completed\n",checks);
}

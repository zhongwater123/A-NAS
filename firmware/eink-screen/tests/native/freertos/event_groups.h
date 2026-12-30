#pragma once
typedef unsigned EventBits_t;typedef unsigned* EventGroupHandle_t;
EventGroupHandle_t xEventGroupCreate(void);
unsigned xEventGroupSetBits(EventGroupHandle_t,unsigned);
unsigned xEventGroupClearBits(EventGroupHandle_t,unsigned);
unsigned xEventGroupWaitBits(EventGroupHandle_t,unsigned,int,int,unsigned);

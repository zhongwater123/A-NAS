#pragma once
#include <stdbool.h>
typedef bool *SemaphoreHandle_t;
SemaphoreHandle_t xSemaphoreCreateBinary(void);
int xSemaphoreGive(SemaphoreHandle_t);
int xSemaphoreTake(SemaphoreHandle_t,unsigned);
void vSemaphoreDelete(SemaphoreHandle_t);

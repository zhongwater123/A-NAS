/* 我们在官方驱动之外加的屏幕函数（实现在 EPD_3in97_c.c，和官方文件编在同一个源文件里，才用得上它的发命令函数）。 */
#pragma once
#include "DEV_Config.h"

#ifdef __cplusplus
extern "C" {
#endif

/* 把一整屏图（800×480，48000 字节）写进屏的两块显存：0x24（新图）和 0x26（旧图），不刷新。
 * 用途：局刷前告诉屏"现在屏上就是这张"。官方的局刷 EPD_3IN97_Display_Partial 只往 0x24 写要刷的那一块，
 * 拿 0x26 当旧图逐点比对，只动变了的点。官方示例是先 Display_Base 全刷一次（两块显存都写成那张图）再局刷；
 * 我们每次醒来屏都断过电、显存是空的，而屏上那张图是知道的（Flash 图槽里存着），所以只写显存、不全刷。
 * 要在 EPD_3IN97_Init() 之后调用。 */
void EPD_3IN97_Load_Base(const UBYTE *Image);

#ifdef __cplusplus
}
#endif

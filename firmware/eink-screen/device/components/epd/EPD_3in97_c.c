/* 官方驱动的文件扩展名是 .cpp，但内容是普通 C。按 C++ 编译时函数名会被修饰，我们的 C 代码就链接不上。
 * 这里把它当 C 源码包进来编译，官方文件保持原样，见 VENDOR.md。 */
#include "upstream/EPD_3in97.cpp"

/* ---- 下面是我们自己加的，不在官方文件里（声明在 EPD_3in97_extra.h） ---- */

#include "EPD_3in97_extra.h"

/* 片选拉低一次，把一整块数据发完（官方驱动是每个字节拉一次片选、每行再等 1ms） */
static void send_block(const UBYTE *data, UDOUBLE len)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_Write_nByte(data, len);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

void EPD_3IN97_Load_Base(const UBYTE *Image)
{
    const UDOUBLE n = (UDOUBLE)(EPD_3IN97_WIDTH / 8) * EPD_3IN97_HEIGHT;
    EPD_3IN97_SendCommand(0x24);   /* 和 EPD_3IN97_Display_Base 前半段同样的两条命令、同样的顺序，只是不刷新 */
    send_block(Image, n);
    EPD_3IN97_SendCommand(0x26);
    send_block(Image, n);
}

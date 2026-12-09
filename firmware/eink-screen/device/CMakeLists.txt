cmake_minimum_required(VERSION 3.16)
# 固件版本：上报给服务端的 fw 字段。
# 局刷测试版：idf.py -DEINK_PARTIAL=1 build（tools/idf.ps1 device-partial 会这样调，并且换一个编译目录），
# 多读一份 sdkconfig.partial 打开 EINK_PARTIAL，版本号另起，服务端日志里一眼能分出来。
if(EINK_USB_BENCH AND EINK_PARTIAL)
    message(FATAL_ERROR "Choose either EINK_USB_BENCH or EINK_PARTIAL")
elseif(EINK_USB_BENCH)
    set(PROJECT_VER "0.2.12-s3-usb")
    set(SDKCONFIG_DEFAULTS "sdkconfig.defaults;sdkconfig.usb-bench")
elseif(EINK_PARTIAL)
    set(PROJECT_VER "0.2.12-s4p")
    set(SDKCONFIG_DEFAULTS "sdkconfig.defaults;sdkconfig.partial")
else()
    set(PROJECT_VER "0.2.12-s3")
endif()
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(eink_device)

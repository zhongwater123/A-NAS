# 电源芯片：XPowersLib（upstream/，原样复制，来源见 VENDOR.md）+ 我们写的 C 接口 axp_c.cpp。
idf_component_register(
    SRCS "axp_c.cpp" "upstream/src/XPowersLibInterface.cpp"
    INCLUDE_DIRS "."
    PRIV_INCLUDE_DIRS "upstream/src"
    REQUIRES esp_driver_i2c
    PRIV_REQUIRES log freertos
)
# 只编 AXP2101 那一套；CONFIG_XPOWERS_ESP_IDF_NEW_API 让库包含新版 I2C 驱动的头文件，
# 不去碰旧版 driver/i2c.h（新旧两套驱动同时链进来，开机会直接报冲突）。官方 CMakeLists 也是这两个定义。
target_compile_definitions(${COMPONENT_LIB} PRIVATE XPOWERS_CHIP_AXP2101 CONFIG_XPOWERS_ESP_IDF_NEW_API)

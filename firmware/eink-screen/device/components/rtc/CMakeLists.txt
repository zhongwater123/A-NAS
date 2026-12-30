# 时钟芯片：SensorLib 0.3.1 里 SensorPCF85063 用到的头文件（upstream/，原样复制，来源见 VENDOR.md）+ 我们写的 C 接口 pcf_c.cpp。
# SensorPCF85063 全写在头文件里，库本身没有要编译的 .cpp。
idf_component_register(
    SRCS "pcf_c.cpp"
    INCLUDE_DIRS "."
    PRIV_INCLUDE_DIRS "upstream/src"
    PRIV_REQUIRES axp esp_driver_i2c esp_driver_gpio esp_driver_spi esp_timer log freertos
)
# CONFIG_SENSORLIB_ESP_IDF_NEW_API 本该由 SensorLib 自带的 Kconfig 给（默认就是它），我们没带那个 Kconfig，在这里直接定义：
# 让库包含新版 I2C 驱动的头文件，不去碰旧版 driver/i2c.h（新旧两套驱动同时链进来，开机会直接报冲突）。
target_compile_definitions(${COMPONENT_LIB} PRIVATE CONFIG_SENSORLIB_ESP_IDF_NEW_API)

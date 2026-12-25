# 温湿度传感器 SHTC3：我们自己按数据手册写的小驱动（见 shtc3.h），借用 components/axp 建的 I2C 总线。
idf_component_register(
    SRCS "shtc3.c"
    INCLUDE_DIRS "."
    PRIV_REQUIRES axp esp_driver_i2c log freertos
)

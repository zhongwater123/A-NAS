idf_component_register(
    SRCS "DEV_Config.c" "EPD_3in97_c.c"
    INCLUDE_DIRS "." "upstream"
    REQUIRES driver esp_timer log
)

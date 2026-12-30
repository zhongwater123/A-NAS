idf_component_register(
    SRCS "main.c" "net.c" "link_wait.c" "http_fetch.c" "protocol.c" "wake_logic.c" "slot_store.c"
    INCLUDE_DIRS "."
    REQUIRES epd axp rtc shtc3 nvs_flash esp_wifi esp_netif esp_event esp_http_client json esp_timer esp_app_format lwip
             esp_partition esp_driver_gpio esp_driver_usb_serial_jtag mbedtls
)

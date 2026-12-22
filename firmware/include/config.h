#pragma once

#include <stddef.h>
#include <stdint.h>

// ============================================================================
// Firmware & Device Identity (Exclusive Auto-Pairing)
// ============================================================================
#define FW_VERSION "2.0.0"
#define FW_BUILD_NAME "ESP32-CAM Studio"

#define DEVICE_ID "ESP32CAM-7F9D5C"
#define TARGET_MAC "38:18:2B:7F:9D:5C"
#define TARGET_MAC_LOWER "38:18:2b:7f:9d:5c"
#define PAIR_TOKEN "esp32cam-7f9d5c-school-9a4e2c7b"
#define PAIR_TOKEN_HINT "esp32cam-...9a4e2c7b"
#define DEVICE_HOSTNAME "esp32cam-7f9d5c"

// ============================================================================
// Wi-Fi Station & Rescue AP Configuration
// ============================================================================
#define WIFI_SSID "School"
#define WIFI_PASS "Welcome687"

#define RESCUE_AP_SSID "ESP32CAM-7F9D5C-RESCUE"
#define RESCUE_AP_PASS "cam7f9d5c"

#define WIFI_CONNECT_TIMEOUT_MS 15000UL
#define WIFI_RECONNECT_INTERVAL_MS 10000UL
#define WIFI_MAX_FAILS_BEFORE_RESCUE 3
#define WIFI_RSSI_POLL_MS 3000UL

// ============================================================================
// Network Ports, Paths & UDP Discovery Beacon
// ============================================================================
#define HTTP_API_PORT 80
#define HTTP_STREAM_PORT 81
#define UDP_BEACON_PORT 4210
#define UDP_BEACON_INTERVAL_MS 2000UL

// Permanent Yandex Cloud VPS Relay (Port 8787 WS for zero-TLS-RAM ESP32 uplink;
// Browsers/Phones connect via Port 443 HTTPS at https://158.160.205.107/esp32cam)
#define RELAY_HOST "158.160.205.107"
#define RELAY_PORT 8787
#define TUNNEL_WS_PATH "/ws/esp-uplink"

#define STREAM_HTTP_PATH "/stream"
#define JPG_HTTP_PATH "/jpg"
#define AUDIO_WS_PATH "/ws/audio"

#define HTTP_API_MAX_URI_HANDLERS 40
#define HTTP_STREAM_MAX_URI_HANDLERS 8
#define STREAM_MAX_CLIENTS 4

// Standard CORS headers for every Port 80 response (including OPTIONS 204)
#define CORS_ALLOW_ORIGIN "*"
#define CORS_ALLOW_METHODS "GET, POST, PUT, DELETE, OPTIONS"
#define CORS_ALLOW_HEADERS "Content-Type, X-Pair-Token"
#define CORS_ALLOW_PRIVATE_NETWORK "true"

// ============================================================================
// AI-Thinker ESP32-CAM Camera Pinout (OV2640)
// ============================================================================
#define PWDN_GPIO_NUM 32
#define RESET_GPIO_NUM -1
#define XCLK_GPIO_NUM 0
#define SIOD_GPIO_NUM 26
#define SIOC_GPIO_NUM 27

#define Y9_GPIO_NUM 35
#define Y8_GPIO_NUM 34
#define Y7_GPIO_NUM 39
#define Y6_GPIO_NUM 36
#define Y5_GPIO_NUM 21
#define Y4_GPIO_NUM 19
#define Y3_GPIO_NUM 18
#define Y2_GPIO_NUM 5

#define VSYNC_GPIO_NUM 25
#define HREF_GPIO_NUM 23
#define PCLK_GPIO_NUM 22

// Camera defaults (quality 16 gives ~2.5x higher FPS with crisp image clarity)
#define CAM_DEFAULT_XCLK_MHZ 20
#define CAM_DEFAULT_QUALITY 16
#define CAM_DEFAULT_FB_COUNT 3

// ============================================================================
// SD_MMC 1-Bit Mode Pins & Storage Paths
// (1-bit mode frees GPIO 4, GPIO 12, and GPIO 13!)
// ============================================================================
#define SD_MMC_CLK_PIN 14
#define SD_MMC_CMD_PIN 15
#define SD_MMC_D0_PIN 2
#define SD_MMC_1BIT_MODE true

#define SD_MOUNT_POINT "/sdcard"
#define SD_DIR_PHOTOS "/photos"
#define SD_DIR_VIDEOS "/videos"
#define SD_DIR_TIMELAPSES "/timelapses"
#define SD_FORMAT_CONFIRM_STR "FORMAT_SD"
#define SD_FATFS_WORKBUF_SIZE 4096

// ============================================================================
// Flash LED & Onboard Status LED
// ============================================================================
#define FLASH_LED_PIN 4
#define FLASH_LED_PWM_FREQ 5000
#define FLASH_LED_PWM_RES 8

#define STATUS_LED_PIN 33
#define STATUS_LED_ACTIVE_LOW true

// ============================================================================
// Audio Engine: Freenove ES7148 + PAM8403 (I2S_NUM_1 Hi-Fi 16-bit) & HW-508 PWM
// ============================================================================
#define AUDIO_DEFAULT_BACKEND "i2s"
#define AUDIO_I2S_MCLK_PIN 1   // U0T -> Freenove SCK (MCLK)
#define AUDIO_I2S_BCLK_PIN 13  // GPIO 13 -> Freenove BCK
#define AUDIO_I2S_DOUT_PIN 12  // GPIO 12 -> Freenove DIN
#define AUDIO_I2S_WS_PIN 3     // U0R -> Freenove LCK (WS)
#define AUDIO_I2S_SAMPLE_RATE 16000

#define AUDIO_DEFAULT_PIN 13
#define AUDIO_DEFAULT_DIFF_PIN 12
#define AUDIO_DEFAULT_DIFFERENTIAL false

#define AUDIO_DEFAULT_VOLUME 80
#define AUDIO_DEFAULT_BOOST 1
#define AUDIO_DEFAULT_SAMPLE_RATE 16000
#define AUDIO_MIN_SAMPLE_RATE 4000
#define AUDIO_MAX_SAMPLE_RATE 22050
#define AUDIO_PWM_CARRIER_FREQ 62500
#define AUDIO_PWM_RESOLUTION 8
#define AUDIO_RINGBUF_SIZE 32768

// ============================================================================
// System, NVS, Watchdog & FreeRTOS Task Tuning
// ============================================================================
#define SERIAL_BAUD 115200
#define NVS_NAMESPACE "esp32cam"
#define WDT_TIMEOUT_MS 20000

#define HTTP_API_STACK_SIZE 10240
#define HTTP_STREAM_STACK_SIZE 8192
#define CAPTURE_TASK_STACK_SIZE 6144
#define CAPTURE_TASK_CORE 1
#define RECORDER_TASK_STACK_SIZE 8192
#define RECORDER_TASK_CORE 1
#define AUDIO_TASK_STACK_SIZE 4096
#define AUDIO_TASK_CORE 0

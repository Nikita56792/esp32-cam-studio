#pragma once

#include <Arduino.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "config.h"
#include "esp_camera.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

// ============================================================================
// Camera Resolution Specification (OV2640 / /api/camera/resolutions)
// ============================================================================
struct ResolutionSpec {
  framesize_t framesize;
  const char* name;
  uint16_t width;
  uint16_t height;
  float expected_fps_min;
  float expected_fps_max;
  float expected_fps;
  uint8_t recommended_quality;
};

inline const ResolutionSpec* getOv2640Resolutions(size_t* outCount) {
  static const ResolutionSpec kResolutions[] = {
      {FRAMESIZE_96X96,   "96X96",   96,   96,   25.0f, 30.0f, 28.0f, 10},
      {FRAMESIZE_QQVGA,   "QQVGA",   160,  120,  25.0f, 30.0f, 28.0f, 10},
      {FRAMESIZE_QCIF,    "QCIF",    176,  144,  24.0f, 30.0f, 27.0f, 10},
      {FRAMESIZE_HQVGA,   "HQVGA",   240,  176,  24.0f, 30.0f, 26.0f, 10},
      {FRAMESIZE_240X240, "240X240", 240,  240,  22.0f, 28.0f, 25.0f, 10},
      {FRAMESIZE_QVGA,    "QVGA",    320,  240,  22.0f, 28.0f, 25.0f, 10},
      {FRAMESIZE_CIF,     "CIF",     400,  296,  20.0f, 26.0f, 24.0f, 11},
      {FRAMESIZE_HVGA,    "HVGA",    480,  320,  18.0f, 25.0f, 22.0f, 11},
      {FRAMESIZE_VGA,     "VGA",     640,  480,  16.0f, 24.0f, 20.0f, 12},
      {FRAMESIZE_SVGA,    "SVGA",    800,  600,  14.0f, 22.0f, 18.0f, 12},
      {FRAMESIZE_XGA,     "XGA",     1024, 768,  8.0f,  14.0f, 11.0f, 14},
      {FRAMESIZE_HD,      "HD",      1280, 720,  7.0f,  13.0f, 10.0f, 14},
      {FRAMESIZE_SXGA,    "SXGA",    1280, 1024, 5.0f,  10.0f, 7.5f,  15},
      {FRAMESIZE_UXGA,    "UXGA",    1600, 1200, 4.0f,  8.0f,  6.0f,  16},
  };
  if (outCount != nullptr) {
    *outCount = sizeof(kResolutions) / sizeof(kResolutions[0]);
  }
  return kResolutions;
}

inline const ResolutionSpec* findResolutionSpec(framesize_t fs) {
  size_t count = 0;
  const ResolutionSpec* table = getOv2640Resolutions(&count);
  for (size_t i = 0; i < count; ++i) {
    if (table[i].framesize == fs) {
      return &table[i];
    }
  }
  return nullptr;
}

// ============================================================================
// Shared Subsystem State Structs
// ============================================================================
struct WifiState {
  bool connected = false;
  bool rescue_ap = false;
  char ssid[64] = WIFI_SSID;
  char ip[24] = "0.0.0.0";
  char bssid[24] = "";
  char mac[24] = TARGET_MAC;
  char hostname[64] = DEVICE_HOSTNAME;
  int8_t rssi = 0;
  uint8_t channel = 0;
  uint32_t reconnects = 0;
  bool paired = false;
  char bridge_host[64] = "";
  uint16_t bridge_port = 8787;
};

struct CameraState {
  bool ready = false;
  char sensor[24] = "OV2640";
  framesize_t framesize = FRAMESIZE_SVGA;
  char resolution[24] = "SVGA";
  uint16_t width = 800;
  uint16_t height = 600;
  int quality = CAM_DEFAULT_QUALITY;
  float actual_fps = 0.0f;
  float expected_fps = 18.0f;
  uint32_t frame_bytes = 0;
  int8_t brightness = 0;      // -2 .. +2
  int8_t contrast = 0;        // -2 .. +2
  int8_t saturation = 0;      // -2 .. +2
  bool hmirror = false;
  bool vflip = false;
  int8_t ae_level = 0;        // -2 .. +2
  bool aec2 = true;
  bool awb = true;
  uint8_t wb_mode = 0;        // 0..4
  bool agc = true;
  uint8_t gainceiling = 2;    // 0..6 (GAINCEILING_2X..128X)
  uint8_t special_effect = 0; // 0..6
  uint8_t flash_duty = 0;     // 0..255
  uint8_t xclk_mhz = CAM_DEFAULT_XCLK_MHZ;
  uint32_t frame_count = 0;
  uint32_t stream_clients = 0;
};

struct SdState {
  bool mounted = false;
  char card_type[16] = "NONE";
  uint32_t total_mb = 0;
  uint32_t used_mb = 0;
  uint32_t free_mb = 0;
  bool recording = false;
  char record_mode[16] = "idle"; // "idle", "video", "timelapse"
  char record_file[128] = "";
  uint32_t record_frames = 0;
  uint32_t record_elapsed_s = 0;
  bool timelapse_active = false;
  uint32_t timelapse_count = 0;
  uint32_t timelapse_interval_ms = 5000;
  uint32_t timelapse_target = 0;
};

struct AudioState {
  char backend[8] = AUDIO_DEFAULT_BACKEND; // "i2s" (ES7148+PAM8403) or "pwm" (HW-508)
  int8_t pin = AUDIO_DEFAULT_PIN;
  int8_t diff_pin = AUDIO_DEFAULT_DIFF_PIN;
  bool differential = AUDIO_DEFAULT_DIFFERENTIAL;
  char mode[16] = "idle"; // "idle", "tone", "siren", "melody", "pcm"
  uint8_t volume = AUDIO_DEFAULT_VOLUME; // 0..100
  uint8_t boost = AUDIO_DEFAULT_BOOST;   // 0..1
  uint16_t sample_rate = AUDIO_DEFAULT_SAMPLE_RATE;
  uint8_t buffer_pct = 0; // 0..100
  uint32_t freq_hz = 0;
};

struct SystemState {
  uint64_t uptime_ms = 0;
  uint32_t free_heap = 0;
  uint32_t min_free_heap = 0;
  uint32_t free_psram = 0;
  uint32_t total_psram = 0;
  uint32_t cpu_mhz = 240;
  float temp_c = 0.0f;
  bool reboot_requested = false;
  char status_led_mode[12] = "auto"; // "auto", "on", "off", "blink"
  bool status_led_on = false;
};

struct AppState {
  char device_id[32] = DEVICE_ID;
  char mac[24] = TARGET_MAC;
  WifiState wifi;
  CameraState camera;
  SdState sd;
  AudioState audio;
  SystemState system;
};

// ============================================================================
// Global State Instance & Synchronization Primitives
// ============================================================================
extern AppState g_state;
extern SemaphoreHandle_t g_stateMutex;

// Built-in Status LED (GPIO 33) control implemented in main.cpp
bool systemSetStatusLedMode(const char* mode);

inline bool appStateInitMutex() {
  if (g_stateMutex == nullptr) {
    g_stateMutex = xSemaphoreCreateMutex();
  }
  return g_stateMutex != nullptr;
}

inline bool appStateLock(TickType_t timeoutTicks = pdMS_TO_TICKS(100)) {
  if (g_stateMutex == nullptr) {
    return false;
  }
  return xSemaphoreTake(g_stateMutex, timeoutTicks) == pdTRUE;
}

inline void appStateUnlock() {
  if (g_stateMutex != nullptr) {
    xSemaphoreGive(g_stateMutex);
  }
}

class StateLockGuard {
 public:
  explicit StateLockGuard(TickType_t timeoutTicks = pdMS_TO_TICKS(100))
      : locked_(appStateLock(timeoutTicks)) {}
  ~StateLockGuard() {
    if (locked_) {
      appStateUnlock();
    }
  }
  bool locked() const { return locked_; }
  explicit operator bool() const { return locked_; }

  StateLockGuard(const StateLockGuard&) = delete;
  StateLockGuard& operator=(const StateLockGuard&) = delete;

 private:
  bool locked_;
};

#define STATE_LOCK() appStateLock(pdMS_TO_TICKS(100))
#define STATE_LOCK_MS(ms) appStateLock(pdMS_TO_TICKS(ms))
#define STATE_UNLOCK() appStateUnlock()
#define STATE_SCOPED_LOCK() StateLockGuard _state_lock_guard_
#define WITH_STATE_LOCK(block)          \
  do {                                  \
    StateLockGuard _state_lock_guard_;  \
    if (_state_lock_guard_.locked()) {  \
      block;                            \
    }                                   \
  } while (0)

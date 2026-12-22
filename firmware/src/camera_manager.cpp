#include "camera_manager.h"

#include <Preferences.h>
#include <atomic>
#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "driver/gpio.h"
#include "driver/ledc.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

namespace {

// ============================================================================
// Constants & LEDC Assignment (Strictly Isolated from XCLK Ch0 & Audio Ch2/3)
// ============================================================================
constexpr ledc_mode_t kFlashLedcMode = LEDC_LOW_SPEED_MODE;
constexpr ledc_timer_t kFlashLedcTimer = LEDC_TIMER_1;
constexpr ledc_channel_t kFlashLedcChannel = LEDC_CHANNEL_1;
constexpr ledc_timer_bit_t kFlashLedcRes = LEDC_TIMER_8_BIT;

constexpr size_t kBrokerInitCapPsram = 256 * 1024;
constexpr size_t kBrokerMaxCapPsram = 768 * 1024;
constexpr size_t kBrokerInitCapDram = 48 * 1024;
constexpr size_t kBrokerMaxCapDram = 96 * 1024;

constexpr size_t kMaxFrameWaiters = 8;
constexpr UBaseType_t kCaptureTaskPriority = 3;

// ============================================================================
// Internal Broker & Synchronization State
// ============================================================================
SemaphoreHandle_t s_sensorMutex = nullptr;
SemaphoreHandle_t s_frameMutex = nullptr;
SemaphoreHandle_t s_flashMutex = nullptr;
SemaphoreHandle_t s_captureOverrideMutex = nullptr;

std::atomic<TaskHandle_t> s_captureTaskHandle{nullptr};
volatile bool s_captureTaskStop = false;
volatile int32_t s_configPending = 0;
volatile bool s_resetFpsStats = false;

bool s_hasPsram = false;
bool s_flashPwmReady = false;
bool s_cameraInitialized = false;
uint16_t s_sensorPid = 0;

// Shared latest JPEG frame in PSRAM (or DRAM fallback)
uint8_t* s_latestBuf = nullptr;
size_t s_latestCap = 0;
size_t s_latestLen = 0;
uint16_t s_latestWidth = 0;
uint16_t s_latestHeight = 0;
uint32_t s_frameSeq = 0;
int64_t s_frameTimestampUs = 0;

// Zero-latency waiter list notified on every newly published frame
TaskHandle_t s_waiters[kMaxFrameWaiters] = {nullptr};

// ============================================================================
// Memory Helpers (PSRAM-First, standard free()-compatible)
// ============================================================================
void* allocFrameMemory(size_t bytes) {
  if (bytes == 0) {
    return nullptr;
  }
  void* ptr = nullptr;
  if (s_hasPsram) {
    ptr = heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  }
  if (ptr == nullptr) {
    ptr = malloc(bytes);
  }
  return ptr;
}

bool ensureBrokerCapacityLocked(size_t required) {
  if (s_latestBuf != nullptr && s_latestCap >= required) {
    return true;
  }
  const size_t maxCap = s_hasPsram ? kBrokerMaxCapPsram : kBrokerMaxCapDram;
  if (required > maxCap) {
    return false;
  }

  size_t newCap = (required < (s_hasPsram ? kBrokerInitCapPsram : kBrokerInitCapDram))
                      ? (s_hasPsram ? kBrokerInitCapPsram : kBrokerInitCapDram)
                      : (required + 32768);
  if (newCap > maxCap) {
    newCap = maxCap;
  }

  uint8_t* newBuf = static_cast<uint8_t*>(allocFrameMemory(newCap));
  if (newBuf == nullptr) {
    // Fallback to exact required size if padded allocation failed
    newCap = required;
    newBuf = static_cast<uint8_t*>(allocFrameMemory(newCap));
    if (newBuf == nullptr) {
      return false;
    }
  }

  if (s_latestBuf != nullptr) {
    free(s_latestBuf);
  }
  s_latestBuf = newBuf;
  s_latestCap = newCap;
  return true;
}

// ============================================================================
// Utility Helpers
// ============================================================================
int clampInt(int v, int lo, int hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

bool equalsIgnoreCase(const char* a, const char* b) {
  if (!a || !b) return false;
  while (*a && *b) {
    if (tolower(static_cast<unsigned char>(*a)) !=
        tolower(static_cast<unsigned char>(*b))) {
      return false;
    }
    ++a;
    ++b;
  }
  return (*a == '\0' && *b == '\0');
}

bool isValidJpegFrame(const camera_fb_t* fb) {
  if (fb == nullptr || fb->buf == nullptr || fb->len < 4) {
    return false;
  }
  // Check JPEG Start-Of-Image marker (0xFF 0xD8)
  return (fb->buf[0] == 0xFF && fb->buf[1] == 0xD8);
}

framesize_t clampFramesizeForHardware(framesize_t fs) {
  if (!s_hasPsram && fs > FRAMESIZE_SVGA) {
    return FRAMESIZE_SVGA;
  }
  if (fs > FRAMESIZE_UXGA) {
    return FRAMESIZE_UXGA;
  }
  if (findResolutionSpec(fs) == nullptr) {
    return FRAMESIZE_SVGA;
  }
  return fs;
}

void initFlashLedPwm() {
  if (s_flashMutex == nullptr) {
    s_flashMutex = xSemaphoreCreateMutex();
  }
  if (s_captureOverrideMutex == nullptr) {
    s_captureOverrideMutex = xSemaphoreCreateMutex();
  }
  if (s_flashMutex != nullptr) {
    xSemaphoreTake(s_flashMutex, pdMS_TO_TICKS(100));
  }

  ledc_timer_config_t timerCfg = {};
  timerCfg.speed_mode = kFlashLedcMode;
  timerCfg.duty_resolution = kFlashLedcRes;
  timerCfg.timer_num = kFlashLedcTimer;
  timerCfg.freq_hz = FLASH_LED_PWM_FREQ;
  timerCfg.clk_cfg = LEDC_AUTO_CLK;
  timerCfg.deconfigure = false;
  esp_err_t tErr = ledc_timer_config(&timerCfg);

  ledc_channel_config_t chCfg = {};
  chCfg.gpio_num = FLASH_LED_PIN;
  chCfg.speed_mode = kFlashLedcMode;
  chCfg.channel = kFlashLedcChannel;
  chCfg.intr_type = LEDC_INTR_DISABLE;
  chCfg.timer_sel = kFlashLedcTimer;
  chCfg.duty = 0;
  chCfg.hpoint = 0;
  chCfg.sleep_mode = LEDC_SLEEP_MODE_NO_ALIVE_NO_PD;
  chCfg.flags.output_invert = 0;
  esp_err_t cErr = ledc_channel_config(&chCfg);

  s_flashPwmReady = (tErr == ESP_OK && cErr == ESP_OK);

  if (s_flashMutex != nullptr) {
    xSemaphoreGive(s_flashMutex);
  }
}

// Acquire s_sensorMutex with priority over cameraCaptureTask
bool lockSensorForConfig(TickType_t timeoutTicks = pdMS_TO_TICKS(1500)) {
  if (s_sensorMutex == nullptr) {
    return false;
  }
  __atomic_add_fetch(&s_configPending, 1, __ATOMIC_SEQ_CST);
  if (xSemaphoreTake(s_sensorMutex, timeoutTicks) != pdTRUE) {
    __atomic_sub_fetch(&s_configPending, 1, __ATOMIC_SEQ_CST);
    return false;
  }
  return true;
}

void unlockSensorForConfig() {
  if (s_sensorMutex != nullptr) {
    xSemaphoreGive(s_sensorMutex);
  }
  __atomic_sub_fetch(&s_configPending, 1, __ATOMIC_SEQ_CST);
}

// Must be called with s_sensorMutex held
void flushStaleFramesLocked(int count) {
  for (int i = 0; i < count; ++i) {
    camera_fb_t* fb = esp_camera_fb_get();
    if (fb != nullptr) {
      esp_camera_fb_return(fb);
    } else {
      break;
    }
  }
}

// Must be called with s_frameMutex held
void notifyAllWaitersLocked() {
  for (size_t i = 0; i < kMaxFrameWaiters; ++i) {
    if (s_waiters[i] != nullptr) {
      TaskHandle_t waiter = s_waiters[i];
      s_waiters[i] = nullptr;
      xTaskNotifyGive(waiter);
    }
  }
}

// Publish a captured frame into the broker and wake all waiting consumers
bool publishFrameToBroker(const camera_fb_t* fb) {
  if (!isValidJpegFrame(fb) || s_frameMutex == nullptr) {
    return false;
  }

  const int64_t nowUs = esp_timer_get_time();
  if (xSemaphoreTake(s_frameMutex, pdMS_TO_TICKS(100)) != pdTRUE) {
    return false;
  }

  bool ok = false;
  if (ensureBrokerCapacityLocked(fb->len)) {
    memcpy(s_latestBuf, fb->buf, fb->len);
    s_latestLen = fb->len;
    s_latestWidth = static_cast<uint16_t>(fb->width);
    s_latestHeight = static_cast<uint16_t>(fb->height);
    ++s_frameSeq;
    if (s_frameSeq == 0) {
      s_frameSeq = 1;  // Keep 0 reserved as "no frame / immediate"
    }
    s_frameTimestampUs = nowUs;
    notifyAllWaitersLocked();
    ok = true;
  }

  xSemaphoreGive(s_frameMutex);
  return ok;
}

// Apply all fields of CameraState snapshot to hardware sensor (s_sensorMutex held)
void applyStateToSensorLocked(sensor_t* s, const CameraState& st) {
  if (s == nullptr) return;

  framesize_t fs = clampFramesizeForHardware(st.framesize);
  if (s->set_framesize) s->set_framesize(s, fs);
  if (s->set_quality) s->set_quality(s, clampInt(st.quality, 4, 63));
  if (s->set_brightness) s->set_brightness(s, clampInt(st.brightness, -2, 2));
  if (s->set_contrast) s->set_contrast(s, clampInt(st.contrast, -2, 2));
  if (s->set_saturation) s->set_saturation(s, clampInt(st.saturation, -2, 2));
  if (s->set_hmirror) s->set_hmirror(s, st.hmirror ? 1 : 0);
  if (s->set_vflip) s->set_vflip(s, st.vflip ? 1 : 0);
  if (s->set_whitebal) s->set_whitebal(s, st.awb ? 1 : 0);
  if (s->set_awb_gain) s->set_awb_gain(s, st.awb ? 1 : 0);
  if (s->set_wb_mode) s->set_wb_mode(s, clampInt(st.wb_mode, 0, 4));
  if (s->set_exposure_ctrl) s->set_exposure_ctrl(s, 1);
  if (s->set_aec2) s->set_aec2(s, st.aec2 ? 1 : 0);
  if (s->set_ae_level) s->set_ae_level(s, clampInt(st.ae_level, -2, 2));
  if (s->set_gain_ctrl) s->set_gain_ctrl(s, st.agc ? 1 : 0);
  if (s->set_gainceiling) {
    s->set_gainceiling(
        s, static_cast<gainceiling_t>(clampInt(st.gainceiling, 0, 6)));
  }
  if (s->set_special_effect) {
    s->set_special_effect(s, clampInt(st.special_effect, 0, 6));
  }

  // Optimal image quality ISP defaults for OV2640/OV3660
  if (s->set_bpc) s->set_bpc(s, 0);
  if (s->set_wpc) s->set_wpc(s, 1);
  if (s->set_raw_gma) s->set_raw_gma(s, 1);
  if (s->set_lenc) s->set_lenc(s, 1);
  if (s->set_dcw) s->set_dcw(s, 1);
  if (s->set_colorbar) s->set_colorbar(s, 0);
}

void syncResolutionFieldsToState(framesize_t fs) {
  const ResolutionSpec* spec = findResolutionSpec(fs);
  if (spec == nullptr) {
    spec = findResolutionSpec(FRAMESIZE_SVGA);
  }
  WITH_STATE_LOCK({
    g_state.camera.framesize = spec->framesize;
    strncpy(g_state.camera.resolution, spec->name,
            sizeof(g_state.camera.resolution) - 1);
    g_state.camera.resolution[sizeof(g_state.camera.resolution) - 1] = '\0';
    g_state.camera.width = spec->width;
    g_state.camera.height = spec->height;
    g_state.camera.expected_fps = spec->expected_fps;
  });
}

// ============================================================================
// High-Priority Capture Task (Pinned to Core 1)
// ============================================================================
void cameraCaptureTask(void* /*arg*/) {
  int64_t windowStartUs = esp_timer_get_time();
  uint32_t windowFrames = 0;
  float emaFps = 0.0f;
  uint32_t consecutiveFails = 0;

  while (!s_captureTaskStop) {
    // Yield cleanly whenever a config/resolution change is waiting
    if (__atomic_load_n(&s_configPending, __ATOMIC_SEQ_CST) > 0) {
      vTaskDelay(pdMS_TO_TICKS(5));
      continue;
    }

    if (s_resetFpsStats) {
      s_resetFpsStats = false;
      windowStartUs = esp_timer_get_time();
      windowFrames = 0;
      emaFps = 0.0f;
    }

    if (xSemaphoreTake(s_sensorMutex, pdMS_TO_TICKS(50)) != pdTRUE) {
      vTaskDelay(pdMS_TO_TICKS(2));
      continue;
    }

    camera_fb_t* fb = esp_camera_fb_get();
    bool published = false;
    size_t frameLen = 0;
    uint16_t frameW = 0;
    uint16_t frameH = 0;

    if (fb != nullptr) {
      if (isValidJpegFrame(fb)) {
        frameLen = fb->len;
        frameW = static_cast<uint16_t>(fb->width);
        frameH = static_cast<uint16_t>(fb->height);
        published = publishFrameToBroker(fb);
      }
      // Return DMA framebuffer immediately so the sensor pipeline never stalls
      esp_camera_fb_return(fb);
    }

    xSemaphoreGive(s_sensorMutex);

    const int64_t nowUs = esp_timer_get_time();
    if (published) {
      consecutiveFails = 0;
      ++windowFrames;

      // Update rolling EMA FPS every ~500ms (~1s effective smoothing window)
      const int64_t elapsedUs = nowUs - windowStartUs;
      bool updateFps = false;
      if (elapsedUs >= 500000LL) {
        const float instFps = (static_cast<float>(windowFrames) * 1000000.0f) /
                              static_cast<float>(elapsedUs);
        if (emaFps <= 0.01f) {
          emaFps = instFps;
        } else {
          constexpr float kAlpha = 0.40f;
          emaFps = (kAlpha * instFps) + ((1.0f - kAlpha) * emaFps);
        }
        windowFrames = 0;
        windowStartUs = nowUs;
        updateFps = true;
      }

      WITH_STATE_LOCK({
        g_state.camera.frame_bytes = static_cast<uint32_t>(frameLen);
        g_state.camera.frame_count++;
        if (frameW > 0 && frameH > 0) {
          g_state.camera.width = frameW;
          g_state.camera.height = frameH;
        }
        if (updateFps) {
          g_state.camera.actual_fps = roundf(emaFps * 10.0f) / 10.0f;
        }
      });

      // Tiny yield keeps IDLE1 / WDT / SD recorder healthy without dropping FPS
      vTaskDelay(1);
    } else {
      ++consecutiveFails;
      if (consecutiveFails == 25) {
        Serial.println("[CAM] Warning: repeated frame capture timeout");
        WITH_STATE_LOCK({
          g_state.camera.actual_fps = 0.0f;
        });
      }
      vTaskDelay(pdMS_TO_TICKS(20));
    }
  }

  s_captureTaskHandle.store(nullptr, std::memory_order_release);
  vTaskDelete(nullptr);
}

// Helper for reading int or bool from cJSON
bool parseJsonBool(const cJSON* item, bool* outVal) {
  if (item == nullptr || outVal == nullptr) return false;
  if (cJSON_IsBool(item)) {
    *outVal = cJSON_IsTrue(item);
    return true;
  }
  if (cJSON_IsNumber(item)) {
    *outVal = (item->valueint != 0);
    return true;
  }
  if (cJSON_IsString(item) && item->valuestring != nullptr) {
    if (equalsIgnoreCase(item->valuestring, "true") ||
        strcmp(item->valuestring, "1") == 0 ||
        equalsIgnoreCase(item->valuestring, "on")) {
      *outVal = true;
      return true;
    }
    if (equalsIgnoreCase(item->valuestring, "false") ||
        strcmp(item->valuestring, "0") == 0 ||
        equalsIgnoreCase(item->valuestring, "off")) {
      *outVal = false;
      return true;
    }
  }
  return false;
}

bool parseJsonInt(const cJSON* item, int* outVal) {
  if (item == nullptr || outVal == nullptr) return false;
  if (cJSON_IsNumber(item)) {
    *outVal = static_cast<int>(lround(item->valuedouble));
    return true;
  }
  if (cJSON_IsBool(item)) {
    *outVal = cJSON_IsTrue(item) ? 1 : 0;
    return true;
  }
  if (cJSON_IsString(item) && item->valuestring != nullptr &&
      item->valuestring[0] != '\0') {
    char* endPtr = nullptr;
    long v = strtol(item->valuestring, &endPtr, 10);
    if (endPtr != item->valuestring) {
      *outVal = static_cast<int>(v);
      return true;
    }
  }
  return false;
}

}  // namespace

// ============================================================================
// Public API Implementation
// ============================================================================

const ResolutionSpec* getResolutionSpecs(size_t* outCount) {
  return getOv2640Resolutions(outCount);
}

const ResolutionSpec* cameraFindResolutionByFramesize(framesize_t fs) {
  return findResolutionSpec(fs);
}

const ResolutionSpec* cameraFindResolutionByName(const char* name) {
  if (name == nullptr || name[0] == '\0') {
    return nullptr;
  }

  size_t count = 0;
  const ResolutionSpec* table = getResolutionSpecs(&count);

  // 1. Direct case-insensitive match on name ("SVGA", "UXGA", "96X96", etc.)
  for (size_t i = 0; i < count; ++i) {
    if (equalsIgnoreCase(table[i].name, name)) {
      return &table[i];
    }
  }

  // 2. Accept "WIDTHxHEIGHT" format (e.g., "800x600", "1280X720", "1600x1200")
  unsigned int w = 0;
  unsigned int h = 0;
  if (sscanf(name, "%u%*[xX]%u", &w, &h) == 2) {
    for (size_t i = 0; i < count; ++i) {
      if (table[i].width == w && table[i].height == h) {
        return &table[i];
      }
    }
  }

  return nullptr;
}

String cameraGetResolutionsJson() {
  size_t count = 0;
  const ResolutionSpec* table = getResolutionSpecs(&count);
  const framesize_t maxFs = s_hasPsram ? FRAMESIZE_UXGA : FRAMESIZE_SVGA;

  String out;
  out.reserve(count * 150 + 16);
  out += '[';

  bool first = true;
  char buf[224];
  for (size_t i = 0; i < count; ++i) {
    if (table[i].framesize > maxFs) {
      continue;
    }
    if (!first) {
      out += ',';
    }
    first = false;
    snprintf(buf, sizeof(buf),
             "{\"framesize\":%d,\"name\":\"%s\",\"width\":%u,\"height\":%u,"
             "\"expected_fps_min\":%.1f,\"expected_fps_max\":%.1f,"
             "\"expected_fps\":%.1f,\"recommended_quality\":%u}",
             static_cast<int>(table[i].framesize), table[i].name,
             static_cast<unsigned>(table[i].width),
             static_cast<unsigned>(table[i].height),
             static_cast<double>(table[i].expected_fps_min),
             static_cast<double>(table[i].expected_fps_max),
             static_cast<double>(table[i].expected_fps),
             static_cast<unsigned>(table[i].recommended_quality));
    out += buf;
  }

  out += ']';
  return out;
}

String cameraGetStatusJson() {
  CameraState snap;
  WITH_STATE_LOCK({ snap = g_state.camera; });

  char buf[640];
  snprintf(buf, sizeof(buf),
           "{\"ready\":%s,\"sensor\":\"%s\",\"framesize\":%d,"
           "\"resolution\":\"%s\",\"width\":%u,\"height\":%u,\"quality\":%d,"
           "\"actual_fps\":%.1f,\"expected_fps\":%.1f,\"frame_bytes\":%lu,"
           "\"brightness\":%d,\"contrast\":%d,\"saturation\":%d,"
           "\"hmirror\":%s,\"vflip\":%s,\"ae_level\":%d,\"aec2\":%s,"
           "\"awb\":%s,\"wb_mode\":%u,\"agc\":%s,\"gainceiling\":%u,"
           "\"special_effect\":%u,\"flash_duty\":%u,\"xclk_mhz\":%u,"
           "\"frame_count\":%lu,\"stream_clients\":%lu}",
           snap.ready ? "true" : "false", snap.sensor,
           static_cast<int>(snap.framesize), snap.resolution,
           static_cast<unsigned>(snap.width),
           static_cast<unsigned>(snap.height), snap.quality,
           static_cast<double>(snap.actual_fps),
           static_cast<double>(snap.expected_fps),
           static_cast<unsigned long>(snap.frame_bytes),
           static_cast<int>(snap.brightness), static_cast<int>(snap.contrast),
           static_cast<int>(snap.saturation), snap.hmirror ? "true" : "false",
           snap.vflip ? "true" : "false", static_cast<int>(snap.ae_level),
           snap.aec2 ? "true" : "false", snap.awb ? "true" : "false",
           static_cast<unsigned>(snap.wb_mode), snap.agc ? "true" : "false",
           static_cast<unsigned>(snap.gainceiling),
           static_cast<unsigned>(snap.special_effect),
           static_cast<unsigned>(snap.flash_duty),
           static_cast<unsigned>(snap.xclk_mhz),
           static_cast<unsigned long>(snap.frame_count),
           static_cast<unsigned long>(snap.stream_clients));
  return String(buf);
}

void cameraSetFlash(uint8_t duty) {
  if (!s_flashPwmReady) {
    initFlashLedPwm();
  }

  if (s_flashMutex != nullptr) {
    xSemaphoreTake(s_flashMutex, pdMS_TO_TICKS(100));
  }

  if (s_flashPwmReady) {
    // For 8-bit LEDC resolution, duty=256 is 100% DC; duty=0..255 maps cleanly.
    const uint32_t hwDuty = (duty == 255) ? 256 : static_cast<uint32_t>(duty);
    ledc_set_duty(kFlashLedcMode, kFlashLedcChannel, hwDuty);
    ledc_update_duty(kFlashLedcMode, kFlashLedcChannel);
  }

  if (s_flashMutex != nullptr) {
    xSemaphoreGive(s_flashMutex);
  }

  WITH_STATE_LOCK({ g_state.camera.flash_duty = duty; });
}

void cameraSavePrefs() {
  CameraState snap;
  WITH_STATE_LOCK({ snap = g_state.camera; });

  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    return;
  }
  prefs.putBool("cam_saved", true);
  prefs.putUChar("cam_fs", static_cast<uint8_t>(snap.framesize));
  prefs.putUChar("cam_q", static_cast<uint8_t>(clampInt(snap.quality, 4, 63)));
  prefs.putChar("cam_br", snap.brightness);
  prefs.putChar("cam_ct", snap.contrast);
  prefs.putChar("cam_st", snap.saturation);
  prefs.putBool("cam_hm", snap.hmirror);
  prefs.putBool("cam_vf", snap.vflip);
  prefs.putBool("cam_awb", snap.awb);
  prefs.putUChar("cam_wbm", snap.wb_mode);
  prefs.putBool("cam_aec2", snap.aec2);
  prefs.putChar("cam_ael", snap.ae_level);
  prefs.putBool("cam_agc", snap.agc);
  prefs.putUChar("cam_gc", snap.gainceiling);
  prefs.putUChar("cam_fx", snap.special_effect);
  prefs.end();
}

void cameraLoadPrefs() {
  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, true)) {
    return;
  }

  const bool hasSaved = prefs.getBool("cam_saved", false);
  if (!hasSaved) {
    prefs.end();
    return;
  }

  const framesize_t savedFs = clampFramesizeForHardware(
      static_cast<framesize_t>(prefs.getUChar("cam_fs", FRAMESIZE_SVGA)));
  const int savedQ =
      clampInt(prefs.getUChar("cam_q", CAM_DEFAULT_QUALITY), 4, 63);
  const int8_t savedBr =
      static_cast<int8_t>(clampInt(prefs.getChar("cam_br", 0), -2, 2));
  const int8_t savedCt =
      static_cast<int8_t>(clampInt(prefs.getChar("cam_ct", 0), -2, 2));
  const int8_t savedSt =
      static_cast<int8_t>(clampInt(prefs.getChar("cam_st", 0), -2, 2));
  const bool savedHm = prefs.getBool("cam_hm", false);
  const bool savedVf = prefs.getBool("cam_vf", false);
  const bool savedAwb = prefs.getBool("cam_awb", true);
  const uint8_t savedWbm =
      static_cast<uint8_t>(clampInt(prefs.getUChar("cam_wbm", 0), 0, 4));
  const bool savedAec2 = prefs.getBool("cam_aec2", true);
  const int8_t savedAel =
      static_cast<int8_t>(clampInt(prefs.getChar("cam_ael", 0), -2, 2));
  const bool savedAgc = prefs.getBool("cam_agc", true);
  const uint8_t savedGc =
      static_cast<uint8_t>(clampInt(prefs.getUChar("cam_gc", 2), 0, 6));
  const uint8_t savedFx =
      static_cast<uint8_t>(clampInt(prefs.getUChar("cam_fx", 0), 0, 6));
  prefs.end();

  WITH_STATE_LOCK({
    g_state.camera.framesize = savedFs;
    g_state.camera.quality = savedQ;
    g_state.camera.brightness = savedBr;
    g_state.camera.contrast = savedCt;
    g_state.camera.saturation = savedSt;
    g_state.camera.hmirror = savedHm;
    g_state.camera.vflip = savedVf;
    g_state.camera.awb = savedAwb;
    g_state.camera.wb_mode = savedWbm;
    g_state.camera.aec2 = savedAec2;
    g_state.camera.ae_level = savedAel;
    g_state.camera.agc = savedAgc;
    g_state.camera.gainceiling = savedGc;
    g_state.camera.special_effect = savedFx;
  });
  syncResolutionFieldsToState(savedFs);
}

bool cameraInit() {
  appStateInitMutex();

  if (s_sensorMutex == nullptr) {
    s_sensorMutex = xSemaphoreCreateMutex();
  }
  if (s_frameMutex == nullptr) {
    s_frameMutex = xSemaphoreCreateMutex();
  }
  if (s_flashMutex == nullptr) {
    s_flashMutex = xSemaphoreCreateMutex();
  }
  if (s_captureOverrideMutex == nullptr) {
    s_captureOverrideMutex = xSemaphoreCreateMutex();
  }

  // Initialize Flash LED on isolated LEDC Timer 1 / Channel 1 (off by default)
  initFlashLedPwm();
  cameraSetFlash(0);

  s_hasPsram = psramFound();

  // Power-cycle camera sensor cleanly via PWDN to recover from warm/soft resets
  if (PWDN_GPIO_NUM >= 0) {
    pinMode(PWDN_GPIO_NUM, OUTPUT);
    digitalWrite(PWDN_GPIO_NUM, HIGH);
    delay(80);
    digitalWrite(PWDN_GPIO_NUM, LOW);
    delay(80);
  }

  // Configure AI-Thinker ESP32-CAM pinout & triple PSRAM buffering
  camera_config_t cfg = {};
  cfg.pin_pwdn = PWDN_GPIO_NUM;
  cfg.pin_reset = RESET_GPIO_NUM;
  cfg.pin_xclk = XCLK_GPIO_NUM;
  cfg.pin_sccb_sda = SIOD_GPIO_NUM;
  cfg.pin_sccb_scl = SIOC_GPIO_NUM;
  cfg.pin_d7 = Y9_GPIO_NUM;
  cfg.pin_d6 = Y8_GPIO_NUM;
  cfg.pin_d5 = Y7_GPIO_NUM;
  cfg.pin_d4 = Y6_GPIO_NUM;
  cfg.pin_d3 = Y5_GPIO_NUM;
  cfg.pin_d2 = Y4_GPIO_NUM;
  cfg.pin_d1 = Y3_GPIO_NUM;
  cfg.pin_d0 = Y2_GPIO_NUM;
  cfg.pin_vsync = VSYNC_GPIO_NUM;
  cfg.pin_href = HREF_GPIO_NUM;
  cfg.pin_pclk = PCLK_GPIO_NUM;

  cfg.xclk_freq_hz = CAM_DEFAULT_XCLK_MHZ * 1000000;
  cfg.ledc_timer = LEDC_TIMER_0;
  cfg.ledc_channel = LEDC_CHANNEL_0;
  cfg.pixel_format = PIXFORMAT_JPEG;
  cfg.grab_mode = CAMERA_GRAB_LATEST;
  cfg.sccb_i2c_port = 0;

  if (s_hasPsram) {
    // Allocate framebuffers sized for UXGA in PSRAM with triple buffering so
    // live switching up to 1600x1200 NEVER overflows DMA buffers or stutters.
    cfg.fb_location = CAMERA_FB_IN_PSRAM;
    cfg.fb_count = 3;
    cfg.frame_size = FRAMESIZE_UXGA;
    cfg.jpeg_quality = 10;
  } else {
    // Graceful fallback when PSRAM is absent: 2 DRAM buffers, SVGA max
    cfg.fb_location = CAMERA_FB_IN_DRAM;
    cfg.fb_count = 2;
    cfg.frame_size = FRAMESIZE_SVGA;
    cfg.jpeg_quality = 14;
  }

  esp_err_t err = esp_camera_init(&cfg);
  if (err != ESP_OK) {
    Serial.printf("[CAM] 1st init failed (0x%x), power-cycling sensor & retrying...\n", err);
    esp_camera_deinit();
    if (PWDN_GPIO_NUM >= 0) {
      digitalWrite(PWDN_GPIO_NUM, HIGH);
      delay(120);
      digitalWrite(PWDN_GPIO_NUM, LOW);
      delay(120);
    }
    err = esp_camera_init(&cfg);
  }
  if (err != ESP_OK && s_hasPsram) {
    Serial.printf("[CAM] PSRAM triple-buffer init failed (0x%x), retrying DRAM fallback...\n",
                  err);
    esp_camera_deinit();
    s_hasPsram = false;
    cfg.fb_location = CAMERA_FB_IN_DRAM;
    cfg.fb_count = 2;
    cfg.frame_size = FRAMESIZE_SVGA;
    cfg.jpeg_quality = 14;
    err = esp_camera_init(&cfg);
  }

  if (err != ESP_OK) {
    Serial.printf("[CAM] esp_camera_init failed: 0x%x\n", err);
    s_cameraInitialized = false;
    WITH_STATE_LOCK({ g_state.camera.ready = false; });
    return false;
  }

  sensor_t* s = esp_camera_sensor_get();
  if (s == nullptr) {
    Serial.println("[CAM] esp_camera_sensor_get returned nullptr");
    s_cameraInitialized = false;
    WITH_STATE_LOCK({ g_state.camera.ready = false; });
    return false;
  }

  s_sensorPid = s->id.PID;
  const char* sensorName = "UNKNOWN";
  if (s_sensorPid == OV2640_PID) {
    sensorName = "OV2640";
  } else if (s_sensorPid == OV3660_PID) {
    sensorName = "OV3660";
  } else {
    camera_sensor_info_t* info = esp_camera_sensor_get_info(&s->id);
    if (info != nullptr && info->name != nullptr) {
      sensorName = info->name;
    }
  }

  // Set sensible baseline defaults (with OV3660-specific tuning before NVS override)
  WITH_STATE_LOCK({
    strncpy(g_state.camera.sensor, sensorName, sizeof(g_state.camera.sensor) - 1);
    g_state.camera.sensor[sizeof(g_state.camera.sensor) - 1] = '\0';
    g_state.camera.framesize = FRAMESIZE_SVGA;
    g_state.camera.quality = CAM_DEFAULT_QUALITY;
    g_state.camera.brightness = (s_sensorPid == OV3660_PID) ? 1 : 0;
    g_state.camera.contrast = 0;
    g_state.camera.saturation = (s_sensorPid == OV3660_PID) ? -2 : 0;
    g_state.camera.hmirror = false;
    g_state.camera.vflip = (s_sensorPid == OV3660_PID);
    g_state.camera.ae_level = 0;
    g_state.camera.aec2 = true;
    g_state.camera.awb = true;
    g_state.camera.wb_mode = 0;
    g_state.camera.agc = true;
    g_state.camera.gainceiling = 2;
    g_state.camera.special_effect = 0;
    g_state.camera.xclk_mhz = CAM_DEFAULT_XCLK_MHZ;
    g_state.camera.actual_fps = 0.0f;
    g_state.camera.frame_bytes = 0;
    g_state.camera.frame_count = 0;
  });
  syncResolutionFieldsToState(FRAMESIZE_SVGA);

  // Restore saved preferences from NVS (if any exist)
  cameraLoadPrefs();

  // Apply loaded / default settings to the sensor
  CameraState activeCfg;
  WITH_STATE_LOCK({ activeCfg = g_state.camera; });
  applyStateToSensorLocked(s, activeCfg);

  // Pre-allocate Frame Broker buffer in PSRAM (or DRAM)
  if (xSemaphoreTake(s_frameMutex, pdMS_TO_TICKS(200)) == pdTRUE) {
    ensureBrokerCapacityLocked(s_hasPsram ? kBrokerInitCapPsram : kBrokerInitCapDram);
    xSemaphoreGive(s_frameMutex);
  }

  // Warm up sensor (discard 3 initial AE/AWB frames) and publish 1st clean frame
  flushStaleFramesLocked(3);
  camera_fb_t* firstFb = esp_camera_fb_get();
  if (firstFb != nullptr) {
    if (publishFrameToBroker(firstFb)) {
      WITH_STATE_LOCK({
        g_state.camera.frame_bytes = static_cast<uint32_t>(firstFb->len);
        g_state.camera.frame_count = 1;
        if (firstFb->width > 0 && firstFb->height > 0) {
          g_state.camera.width = static_cast<uint16_t>(firstFb->width);
          g_state.camera.height = static_cast<uint16_t>(firstFb->height);
        }
      });
    }
    esp_camera_fb_return(firstFb);
  }

  s_cameraInitialized = true;
  WITH_STATE_LOCK({ g_state.camera.ready = true; });

  Serial.printf("[CAM] Initialized %s (%s, fb_count=%d, res=%s %ux%u, q=%d)\n",
                sensorName, s_hasPsram ? "PSRAM" : "DRAM",
                s_hasPsram ? 3 : 2, activeCfg.resolution,
                static_cast<unsigned>(activeCfg.width),
                static_cast<unsigned>(activeCfg.height), activeCfg.quality);
  return true;
}

void cameraStartTask() {
  if (!s_cameraInitialized || s_captureTaskHandle.load(std::memory_order_acquire) != nullptr) {
    return;
  }
  s_captureTaskStop = false;
  TaskHandle_t handle = nullptr;
  BaseType_t res = xTaskCreatePinnedToCore(
      cameraCaptureTask, "cam_capture", CAPTURE_TASK_STACK_SIZE, nullptr,
      kCaptureTaskPriority, &handle, CAPTURE_TASK_CORE);
  if (res != pdPASS) {
    s_captureTaskHandle.store(nullptr, std::memory_order_release);
    Serial.println("[CAM] Failed to create cameraCaptureTask!");
  } else {
    s_captureTaskHandle.store(handle, std::memory_order_release);
  }
}

void cameraStopTask() {
  if (s_captureTaskHandle.load(std::memory_order_acquire) == nullptr) {
    return;
  }
  s_captureTaskStop = true;
  uint32_t waited = 0;
  while (s_captureTaskHandle.load(std::memory_order_acquire) != nullptr && waited < 1000) {
    vTaskDelay(pdMS_TO_TICKS(10));
    waited += 10;
  }
}

bool cameraIsReady() {
  bool ready = false;
  WITH_STATE_LOCK({ ready = g_state.camera.ready; });
  return ready && s_cameraInitialized;
}

uint32_t cameraGetLatestSeq() {
  uint32_t seq = 0;
  if (s_frameMutex != nullptr &&
      xSemaphoreTake(s_frameMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
    seq = s_frameSeq;
    xSemaphoreGive(s_frameMutex);
  }
  return seq;
}

int64_t cameraGetLatestTimestampUs() {
  int64_t ts = 0;
  if (s_frameMutex != nullptr &&
      xSemaphoreTake(s_frameMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
    ts = s_frameTimestampUs;
    xSemaphoreGive(s_frameMutex);
  }
  return ts;
}

bool cameraCopyLatestFrame(uint8_t** outBuf,
                           size_t* outLen,
                           uint32_t* outSeq,
                           uint32_t waitAfterSeq,
                           uint32_t timeoutMs) {
  if (outBuf == nullptr || outLen == nullptr) {
    return false;
  }
  *outBuf = nullptr;
  *outLen = 0;

  if (!s_cameraInitialized || s_frameMutex == nullptr) {
    return false;
  }

  // Fallback if caller requests a frame before cameraStartTask() was invoked
  if (s_captureTaskHandle.load(std::memory_order_acquire) == nullptr && s_sensorMutex != nullptr) {
    if (xSemaphoreTake(s_sensorMutex, pdMS_TO_TICKS(timeoutMs)) == pdTRUE) {
      camera_fb_t* fb = esp_camera_fb_get();
      if (fb != nullptr) {
        publishFrameToBroker(fb);
        esp_camera_fb_return(fb);
      }
      xSemaphoreGive(s_sensorMutex);
    }
  }

  const int64_t deadlineUs =
      esp_timer_get_time() + (static_cast<int64_t>(timeoutMs) * 1000LL);
  const TaskHandle_t self = xTaskGetCurrentTaskHandle();

  while (true) {
    if (xSemaphoreTake(s_frameMutex, pdMS_TO_TICKS(50)) != pdTRUE) {
      if (esp_timer_get_time() >= deadlineUs) {
        return false;
      }
      continue;
    }

    const bool hasMatchingFrame =
        (s_latestBuf != nullptr && s_latestLen > 0) &&
        ((waitAfterSeq == 0 && s_frameSeq > 0) ||
         (waitAfterSeq > 0 &&
          static_cast<int32_t>(s_frameSeq - waitAfterSeq) > 0));

    if (hasMatchingFrame) {
      const size_t len = s_latestLen;
      const uint32_t seq = s_frameSeq;
      uint8_t* copy = static_cast<uint8_t*>(allocFrameMemory(len));
      if (copy != nullptr) {
        memcpy(copy, s_latestBuf, len);
      }
      xSemaphoreGive(s_frameMutex);

      if (copy == nullptr) {
        return false;
      }
      *outBuf = copy;
      *outLen = len;
      if (outSeq != nullptr) {
        *outSeq = seq;
      }
      return true;
    }

    const int64_t remainUs = deadlineUs - esp_timer_get_time();
    if (remainUs <= 0) {
      xSemaphoreGive(s_frameMutex);
      return false;
    }

    // Register current task for zero-latency wake on next published frame
    int slot = -1;
    for (size_t i = 0; i < kMaxFrameWaiters; ++i) {
      if (s_waiters[i] == self) {
        slot = static_cast<int>(i);
        break;
      }
      if (s_waiters[i] == nullptr && slot < 0) {
        slot = static_cast<int>(i);
      }
    }
    if (slot >= 0) {
      s_waiters[slot] = self;
      // Drain any stale notification before waiting
      ulTaskNotifyTake(pdTRUE, 0);
    }
    xSemaphoreGive(s_frameMutex);

    const uint32_t waitMs =
        static_cast<uint32_t>((remainUs + 999LL) / 1000LL);
    if (slot >= 0) {
      ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(waitMs > 100 ? 100 : waitMs));
      // Always unregister waiter before returning so a deleted task handle can never dangle
      if (xSemaphoreTake(s_frameMutex, portMAX_DELAY) == pdTRUE) {
        if (s_waiters[slot] == self) {
          s_waiters[slot] = nullptr;
        }
        xSemaphoreGive(s_frameMutex);
      }
    } else {
      vTaskDelay(pdMS_TO_TICKS(waitMs > 5 ? 5 : waitMs));
    }
  }
}

bool cameraCopyLatestFrameInto(uint8_t* dstBuf,
                               size_t dstCap,
                               size_t* outLen,
                               uint32_t* outSeq,
                               uint32_t waitAfterSeq,
                               uint32_t timeoutMs) {
  if (dstBuf == nullptr || dstCap == 0 || outLen == nullptr) {
    return false;
  }
  *outLen = 0;

  uint8_t* tmp = nullptr;
  size_t tmpLen = 0;
  uint32_t tmpSeq = 0;
  if (!cameraCopyLatestFrame(&tmp, &tmpLen, &tmpSeq, waitAfterSeq, timeoutMs)) {
    return false;
  }
  bool ok = false;
  if (tmpLen <= dstCap) {
    memcpy(dstBuf, tmp, tmpLen);
    *outLen = tmpLen;
    if (outSeq != nullptr) {
      *outSeq = tmpSeq;
    }
    ok = true;
  }
  free(tmp);
  return ok;
}

bool cameraCaptureSingleJpeg(uint8_t** outBuf,
                             size_t* outLen,
                             int overrideQuality,
                             int flashDuty) {
  if (outBuf == nullptr || outLen == nullptr) {
    return false;
  }
  *outBuf = nullptr;
  *outLen = 0;

  if (!s_cameraInitialized) {
    return false;
  }

  // Fast path: no quality or flash override — grab fresh frame straight from broker
  if (overrideQuality < 0 && flashDuty < 0) {
    return cameraCopyLatestFrame(outBuf, outLen, nullptr, 0, 1200);
  }

  // Serialize flash/quality override captures so concurrent requests never clobber restore state
  bool overrideLocked = false;
  if (s_captureOverrideMutex != nullptr) {
    overrideLocked = (xSemaphoreTake(s_captureOverrideMutex, pdMS_TO_TICKS(2500)) == pdTRUE);
    if (!overrideLocked) {
      return false;
    }
  }

  uint8_t prevFlash = 0;
  int prevQuality = CAM_DEFAULT_QUALITY;
  WITH_STATE_LOCK({
    prevFlash = g_state.camera.flash_duty;
    prevQuality = g_state.camera.quality;
  });

  if (flashDuty >= 0) {
    cameraSetFlash(static_cast<uint8_t>(clampInt(flashDuty, 0, 255)));
    vTaskDelay(pdMS_TO_TICKS(120));  // Let auto-exposure settle with flash
  }

  bool ok = false;
  if (overrideQuality >= 0) {
    const int targetQ = clampInt(overrideQuality, 4, 63);
    if (lockSensorForConfig(pdMS_TO_TICKS(1500))) {
      sensor_t* s = esp_camera_sensor_get();
      if (s != nullptr && s->set_quality) {
        s->set_quality(s, targetQ);
        flushStaleFramesLocked(2);
      }
      camera_fb_t* fb = esp_camera_fb_get();
      if (fb != nullptr) {
        if (isValidJpegFrame(fb)) {
          uint8_t* copy = static_cast<uint8_t*>(allocFrameMemory(fb->len));
          if (copy != nullptr) {
            memcpy(copy, fb->buf, fb->len);
            *outBuf = copy;
            *outLen = fb->len;
            ok = true;
          }
        }
        esp_camera_fb_return(fb);
      }
      if (s != nullptr && s->set_quality) {
        s->set_quality(s, prevQuality);
      }
      unlockSensorForConfig();
    }
  } else {
    // Only flash was overridden — wait for a brand new frame illuminated by flash
    const uint32_t seqNow = cameraGetLatestSeq();
    ok = cameraCopyLatestFrame(outBuf, outLen, nullptr, seqNow, 1500);
  }

  if (flashDuty >= 0) {
    cameraSetFlash(prevFlash);
  }
  if (overrideLocked) {
    xSemaphoreGive(s_captureOverrideMutex);
  }
  return ok;
}

bool cameraSetFramesize(framesize_t fs, bool saveToNvs) {
  if (!s_cameraInitialized) {
    return false;
  }

  const framesize_t targetFs = clampFramesizeForHardware(fs);
  if (!lockSensorForConfig(pdMS_TO_TICKS(1500))) {
    return false;
  }

  bool ok = false;
  sensor_t* s = esp_camera_sensor_get();
  if (s != nullptr && s->set_framesize) {
    if (s->set_framesize(s, targetFs) == 0) {
      flushStaleFramesLocked(2);
      syncResolutionFieldsToState(targetFs);
      s_resetFpsStats = true;
      ok = true;
    }
  }

  unlockSensorForConfig();

  if (ok && saveToNvs) {
    cameraSavePrefs();
  }
  return ok;
}

bool cameraSetQuality(int quality, bool saveToNvs) {
  if (!s_cameraInitialized) {
    return false;
  }

  const int q = clampInt(quality, 4, 63);
  if (!lockSensorForConfig(pdMS_TO_TICKS(1500))) {
    return false;
  }

  bool ok = false;
  sensor_t* s = esp_camera_sensor_get();
  if (s != nullptr && s->set_quality) {
    if (s->set_quality(s, q) == 0) {
      WITH_STATE_LOCK({ g_state.camera.quality = q; });
      ok = true;
    }
  }

  unlockSensorForConfig();

  if (ok && saveToNvs) {
    cameraSavePrefs();
  }
  return ok;
}

bool cameraApplyConfigJson(const String& json) {
  if (!s_cameraInitialized || json.length() == 0) {
    return false;
  }

  cJSON* root = cJSON_Parse(json.c_str());
  if (root == nullptr || !cJSON_IsObject(root)) {
    if (root != nullptr) cJSON_Delete(root);
    return false;
  }

  // Handle flash_duty first (independent LEDC hardware, does not need sensor lock)
  const cJSON* flashItem = cJSON_GetObjectItemCaseSensitive(root, "flash_duty");
  if (flashItem == nullptr) {
    flashItem = cJSON_GetObjectItemCaseSensitive(root, "flash");
  }
  if (flashItem != nullptr) {
    int duty = 0;
    if (cJSON_IsBool(flashItem)) {
      duty = cJSON_IsTrue(flashItem) ? 255 : 0;
      cameraSetFlash(static_cast<uint8_t>(duty));
    } else if (parseJsonInt(flashItem, &duty)) {
      cameraSetFlash(static_cast<uint8_t>(clampInt(duty, 0, 255)));
    }
  }

  // Parse requested framesize (supports numeric framesize OR string name OR "resolution")
  bool hasFramesize = false;
  framesize_t targetFs = FRAMESIZE_SVGA;
  const cJSON* fsItem = cJSON_GetObjectItemCaseSensitive(root, "framesize");
  const cJSON* resItem = cJSON_GetObjectItemCaseSensitive(root, "resolution");
  const cJSON* sizeNode = (fsItem != nullptr) ? fsItem : resItem;
  if (sizeNode != nullptr) {
    if (cJSON_IsNumber(sizeNode)) {
      targetFs =
          clampFramesizeForHardware(static_cast<framesize_t>(sizeNode->valueint));
      hasFramesize = true;
    } else if (cJSON_IsString(sizeNode) && sizeNode->valuestring != nullptr) {
      const ResolutionSpec* spec =
          cameraFindResolutionByName(sizeNode->valuestring);
      if (spec != nullptr) {
        targetFs = clampFramesizeForHardware(spec->framesize);
        hasFramesize = true;
      } else {
        // Also support numeric string like "10"
        int numFs = -1;
        if (parseJsonInt(sizeNode, &numFs) && numFs >= 0) {
          targetFs =
              clampFramesizeForHardware(static_cast<framesize_t>(numFs));
          hasFramesize = true;
        }
      }
    }
  }

  // Parse all remaining sensor controls
  int quality = 0, brightness = 0, contrast = 0, saturation = 0;
  int wbMode = 0, aeLevel = 0, gainceiling = 0, specialEffect = 0, xclkMhz = 0;
  bool hmirror = false, vflip = false, awb = true, aec2 = true, agc = true;

  const bool hasQuality =
      parseJsonInt(cJSON_GetObjectItemCaseSensitive(root, "quality"), &quality);
  const bool hasBrightness = parseJsonInt(
      cJSON_GetObjectItemCaseSensitive(root, "brightness"), &brightness);
  const bool hasContrast = parseJsonInt(
      cJSON_GetObjectItemCaseSensitive(root, "contrast"), &contrast);
  const bool hasSaturation = parseJsonInt(
      cJSON_GetObjectItemCaseSensitive(root, "saturation"), &saturation);
  const bool hasHmirror = parseJsonBool(
      cJSON_GetObjectItemCaseSensitive(root, "hmirror"), &hmirror);
  const bool hasVflip =
      parseJsonBool(cJSON_GetObjectItemCaseSensitive(root, "vflip"), &vflip);
  const bool hasAwb =
      parseJsonBool(cJSON_GetObjectItemCaseSensitive(root, "awb"), &awb);
  const bool hasWbMode =
      parseJsonInt(cJSON_GetObjectItemCaseSensitive(root, "wb_mode"), &wbMode);
  const bool hasAec2 =
      parseJsonBool(cJSON_GetObjectItemCaseSensitive(root, "aec2"), &aec2);
  const bool hasAeLevel = parseJsonInt(
      cJSON_GetObjectItemCaseSensitive(root, "ae_level"), &aeLevel);
  const bool hasAgc =
      parseJsonBool(cJSON_GetObjectItemCaseSensitive(root, "agc"), &agc);
  const bool hasGainceiling = parseJsonInt(
      cJSON_GetObjectItemCaseSensitive(root, "gainceiling"), &gainceiling);
  const bool hasSpecialEffect = parseJsonInt(
      cJSON_GetObjectItemCaseSensitive(root, "special_effect"), &specialEffect);
  const bool hasXclk = parseJsonInt(
      cJSON_GetObjectItemCaseSensitive(root, "xclk_mhz"), &xclkMhz);

  cJSON_Delete(root);

  const bool anySensorChange =
      hasFramesize || hasQuality || hasBrightness || hasContrast ||
      hasSaturation || hasHmirror || hasVflip || hasAwb || hasWbMode ||
      hasAec2 || hasAeLevel || hasAgc || hasGainceiling || hasSpecialEffect ||
      hasXclk;

  if (!anySensorChange) {
    return true;
  }

  if (!lockSensorForConfig(pdMS_TO_TICKS(1500))) {
    return false;
  }

  sensor_t* s = esp_camera_sensor_get();
  if (s == nullptr) {
    unlockSensorForConfig();
    return false;
  }

  bool framesizeChanged = false;
  if (hasFramesize && s->set_framesize) {
    framesize_t curFs = FRAMESIZE_SVGA;
    WITH_STATE_LOCK({ curFs = g_state.camera.framesize; });
    if (targetFs != curFs) {
      if (s->set_framesize(s, targetFs) == 0) {
        syncResolutionFieldsToState(targetFs);
        framesizeChanged = true;
        s_resetFpsStats = true;
      }
    }
  }

  if (hasQuality && s->set_quality) {
    const int q = clampInt(quality, 4, 63);
    if (s->set_quality(s, q) == 0) {
      WITH_STATE_LOCK({ g_state.camera.quality = q; });
    }
  }
  if (hasBrightness && s->set_brightness) {
    const int v = clampInt(brightness, -2, 2);
    if (s->set_brightness(s, v) == 0) {
      WITH_STATE_LOCK({ g_state.camera.brightness = static_cast<int8_t>(v); });
    }
  }
  if (hasContrast && s->set_contrast) {
    const int v = clampInt(contrast, -2, 2);
    if (s->set_contrast(s, v) == 0) {
      WITH_STATE_LOCK({ g_state.camera.contrast = static_cast<int8_t>(v); });
    }
  }
  if (hasSaturation && s->set_saturation) {
    const int v = clampInt(saturation, -2, 2);
    if (s->set_saturation(s, v) == 0) {
      WITH_STATE_LOCK({ g_state.camera.saturation = static_cast<int8_t>(v); });
    }
  }
  if (hasHmirror && s->set_hmirror) {
    if (s->set_hmirror(s, hmirror ? 1 : 0) == 0) {
      WITH_STATE_LOCK({ g_state.camera.hmirror = hmirror; });
    }
  }
  if (hasVflip && s->set_vflip) {
    if (s->set_vflip(s, vflip ? 1 : 0) == 0) {
      WITH_STATE_LOCK({ g_state.camera.vflip = vflip; });
    }
  }
  if (hasAwb && s->set_whitebal) {
    if (s->set_whitebal(s, awb ? 1 : 0) == 0) {
      if (s->set_awb_gain) s->set_awb_gain(s, awb ? 1 : 0);
      WITH_STATE_LOCK({ g_state.camera.awb = awb; });
    }
  }
  if (hasWbMode && s->set_wb_mode) {
    const int v = clampInt(wbMode, 0, 4);
    if (s->set_wb_mode(s, v) == 0) {
      WITH_STATE_LOCK({ g_state.camera.wb_mode = static_cast<uint8_t>(v); });
    }
  }
  if (hasAec2 && s->set_aec2) {
    if (s->set_aec2(s, aec2 ? 1 : 0) == 0) {
      WITH_STATE_LOCK({ g_state.camera.aec2 = aec2; });
    }
  }
  if (hasAeLevel && s->set_ae_level) {
    const int v = clampInt(aeLevel, -2, 2);
    if (s->set_ae_level(s, v) == 0) {
      WITH_STATE_LOCK({ g_state.camera.ae_level = static_cast<int8_t>(v); });
    }
  }
  if (hasAgc && s->set_gain_ctrl) {
    if (s->set_gain_ctrl(s, agc ? 1 : 0) == 0) {
      WITH_STATE_LOCK({ g_state.camera.agc = agc; });
    }
  }
  if (hasGainceiling && s->set_gainceiling) {
    const int v = clampInt(gainceiling, 0, 6);
    if (s->set_gainceiling(s, static_cast<gainceiling_t>(v)) == 0) {
      WITH_STATE_LOCK(
          { g_state.camera.gainceiling = static_cast<uint8_t>(v); });
    }
  }
  if (hasSpecialEffect && s->set_special_effect) {
    const int v = clampInt(specialEffect, 0, 6);
    if (s->set_special_effect(s, v) == 0) {
      WITH_STATE_LOCK(
          { g_state.camera.special_effect = static_cast<uint8_t>(v); });
    }
  }
  if (hasXclk && s->set_xclk) {
    const int mhz = clampInt(xclkMhz, 10, 24);
    uint8_t curMhz = CAM_DEFAULT_XCLK_MHZ;
    WITH_STATE_LOCK({ curMhz = g_state.camera.xclk_mhz; });
    if (mhz != curMhz) {
      if (s->set_xclk(s, LEDC_TIMER_0, mhz) == 0) {
        WITH_STATE_LOCK({ g_state.camera.xclk_mhz = static_cast<uint8_t>(mhz); });
      }
    }
  }

  if (framesizeChanged) {
    flushStaleFramesLocked(2);
  }

  unlockSensorForConfig();

  // Persist updated preferences to NVS
  cameraSavePrefs();
  return true;
}

void cameraResetDefaults() {
  cameraSetFlash(0);

  if (!s_cameraInitialized) {
    return;
  }

  if (!lockSensorForConfig(pdMS_TO_TICKS(1500))) {
    return;
  }

  CameraState defaults;
  WITH_STATE_LOCK({
    g_state.camera.framesize = FRAMESIZE_SVGA;
    g_state.camera.quality = CAM_DEFAULT_QUALITY;
    g_state.camera.brightness = (s_sensorPid == OV3660_PID) ? 1 : 0;
    g_state.camera.contrast = 0;
    g_state.camera.saturation = (s_sensorPid == OV3660_PID) ? -2 : 0;
    g_state.camera.hmirror = false;
    g_state.camera.vflip = (s_sensorPid == OV3660_PID);
    g_state.camera.ae_level = 0;
    g_state.camera.aec2 = true;
    g_state.camera.awb = true;
    g_state.camera.wb_mode = 0;
    g_state.camera.agc = true;
    g_state.camera.gainceiling = 2;
    g_state.camera.special_effect = 0;
    g_state.camera.xclk_mhz = CAM_DEFAULT_XCLK_MHZ;
    defaults = g_state.camera;
  });
  syncResolutionFieldsToState(FRAMESIZE_SVGA);

  sensor_t* s = esp_camera_sensor_get();
  if (s != nullptr) {
    applyStateToSensorLocked(s, defaults);
    flushStaleFramesLocked(2);
  }
  s_resetFpsStats = true;

  unlockSensorForConfig();

  cameraSavePrefs();
}

void cameraOnStreamClientChange(int delta) {
  WITH_STATE_LOCK({
    int64_t next = static_cast<int64_t>(g_state.camera.stream_clients) + delta;
    if (next < 0) next = 0;
    g_state.camera.stream_clients = static_cast<uint32_t>(next);
  });
}

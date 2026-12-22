#include <Arduino.h>
#include <Preferences.h>
#include <esp_task_wdt.h>
#include <esp_timer.h>
#include <math.h>
#include <string.h>

#include "soc/rtc_cntl_reg.h"
#include "soc/soc.h"

#include "app_state.h"
#include "audio_hw508.h"
#include "camera_manager.h"
#include "config.h"
#include "sd_manager.h"
#include "tunnel_client.h"
#include "web_server.h"
#include "wifi_manager.h"

// ============================================================================
// Global Shared State Definitions (declared extern in app_state.h)
// ============================================================================
AppState g_state;
SemaphoreHandle_t g_stateMutex = nullptr;

namespace {

// ============================================================================
// Runtime Timing & Watchdog Constants
// ============================================================================
constexpr uint32_t kWdtTimeoutMs = 25000UL;          // 25s so FAT32 SD format never trips WDT
constexpr uint32_t kTelemetryIntervalMs = 250UL;     // Uptime/heap refresh cadence
constexpr uint32_t kTempReadIntervalMs = 2000UL;     // Internal temp sensor read cadence
constexpr uint32_t kRebootGraceDelayMs = 600UL;      // Allow HTTP /api/system/reboot reply to flush
constexpr size_t kSerialCmdBufSize = 128;

// ============================================================================
// Module-Private Runtime State
// ============================================================================
bool s_wdtSubscribed = false;
bool s_ledState = false;
uint32_t s_lastTelemetryMs = 0;
uint32_t s_lastTempReadMs = 0;
float s_cachedTempC = 0.0f;

bool s_rebootPending = false;
uint32_t s_rebootScheduledAtMs = 0;

char s_serialBuf[kSerialCmdBufSize] = {0};
size_t s_serialLen = 0;
bool s_serialOverflow = false;

// ============================================================================
// Status LED (GPIO 33, Active LOW on AI-Thinker ESP32-CAM)
// ============================================================================
void setStatusLed(bool on) {
  s_ledState = on;
  const uint8_t level = STATUS_LED_ACTIVE_LOW ? (on ? LOW : HIGH) : (on ? HIGH : LOW);
  digitalWrite(STATUS_LED_PIN, level);
  if (STATE_LOCK_MS(5)) {
    g_state.system.status_led_on = on;
    STATE_UNLOCK();
  }
}

void loadStatusLedModeFromNvs() {
  Preferences prefs;
  if (prefs.begin(NVS_NAMESPACE, true)) {
    String mode = prefs.getString("led_mode", "auto");
    prefs.end();
    mode.trim();
    mode.toLowerCase();
    if (mode == "auto" || mode == "on" || mode == "off" || mode == "blink") {
      WITH_STATE_LOCK({
        snprintf(g_state.system.status_led_mode, sizeof(g_state.system.status_led_mode),
                 "%s", mode.c_str());
      });
    }
  }
}

void updateStatusLed(uint32_t nowMs) {
  bool wifiConnected = false;
  bool isRecording = false;
  char ledMode[12] = "auto";

  if (STATE_LOCK_MS(10)) {
    wifiConnected = g_state.wifi.connected;
    isRecording = g_state.sd.recording || g_state.sd.timelapse_active;
    snprintf(ledMode, sizeof(ledMode), "%s", g_state.system.status_led_mode);
    STATE_UNLOCK();
  }

  bool desiredOn = false;
  if (strcmp(ledMode, "on") == 0) {
    desiredOn = true;
  } else if (strcmp(ledMode, "off") == 0) {
    desiredOn = false;
  } else if (strcmp(ledMode, "blink") == 0) {
    desiredOn = ((nowMs % 500UL) < 250UL);
  } else if (isRecording) {
    // Double-blink pattern while recording video or timelapse (1000 ms cycle)
    const uint32_t phase = nowMs % 1000UL;
    desiredOn = (phase < 90UL) || (phase >= 190UL && phase < 280UL);
  } else if (!wifiConnected) {
    // Fast blink while connecting / scanning / Rescue AP (200 ms cycle)
    desiredOn = ((nowMs % 200UL) < 100UL);
  } else {
    // Slow heartbeat when connected to Wi-Fi (2500 ms cycle)
    desiredOn = ((nowMs % 2500UL) < 120UL);
  }

  if (desiredOn != s_ledState) {
    setStatusLed(desiredOn);
  }
}

// ============================================================================
// ESP-IDF 5.x Task Watchdog Setup (25s timeout)
// ============================================================================
void initWatchdog() {
  esp_task_wdt_config_t wdtCfg = {};
  wdtCfg.timeout_ms = kWdtTimeoutMs;
  wdtCfg.idle_core_mask = 0;
  wdtCfg.trigger_panic = true;

  esp_err_t err = esp_task_wdt_reconfigure(&wdtCfg);
  if (err == ESP_ERR_INVALID_STATE) {
    // TWDT not yet initialized by framework — initialize cleanly
    err = esp_task_wdt_init(&wdtCfg);
  }

  if (err != ESP_OK) {
    Serial.printf("[Main] WARNING: Task WDT configure returned %d\n", static_cast<int>(err));
    return;
  }

  esp_err_t statusErr = esp_task_wdt_status(nullptr);
  if (statusErr == ESP_OK) {
    s_wdtSubscribed = true;
  } else {
    esp_err_t addErr = esp_task_wdt_add(nullptr);
    if (addErr == ESP_OK || addErr == ESP_ERR_INVALID_ARG) {
      s_wdtSubscribed = true;
    } else {
      Serial.printf("[Main] WARNING: esp_task_wdt_add(NULL) failed: %d\n",
                    static_cast<int>(addErr));
    }
  }

  Serial.printf("[Main] Task Watchdog active (%lu ms timeout, subscribed=%s)\n",
                static_cast<unsigned long>(kWdtTimeoutMs),
                s_wdtSubscribed ? "true" : "false");
}

inline void feedWatchdog() {
  if (s_wdtSubscribed) {
    esp_task_wdt_reset();
  }
}

// ============================================================================
// System Telemetry Update (g_state.system)
// ============================================================================
void updateSystemTelemetry(bool forceTempRead) {
  const uint32_t nowMs = millis();
  if (forceTempRead || (nowMs - s_lastTempReadMs >= kTempReadIntervalMs)) {
    const float t = temperatureRead();
    if (!isnan(t) && isfinite(t)) {
      s_cachedTempC = t;
    }
    s_lastTempReadMs = nowMs;
  }

  const uint64_t uptimeMs = static_cast<uint64_t>(esp_timer_get_time() / 1000ULL);
  const uint32_t freeHeap = ESP.getFreeHeap();
  const uint32_t minFreeHeap = ESP.getMinFreeHeap();
  const uint32_t freePsram = psramFound() ? ESP.getFreePsram() : 0U;
  const uint32_t totalPsram = psramFound() ? ESP.getPsramSize() : 0U;
  const uint32_t cpuMhz = ESP.getCpuFreqMHz();

  if (STATE_LOCK_MS(20)) {
    g_state.system.uptime_ms = uptimeMs;
    g_state.system.free_heap = freeHeap;
    g_state.system.min_free_heap = minFreeHeap;
    g_state.system.free_psram = freePsram;
    g_state.system.total_psram = totalPsram;
    g_state.system.cpu_mhz = cpuMhz;
    g_state.system.temp_c = s_cachedTempC;
    STATE_UNLOCK();
  }
}

// ============================================================================
// Clean Reboot Handler
// ============================================================================
void executeCleanReboot() {
  Serial.println("[Main] Executing clean system reboot...");
  audioStop();
  sdStopVideo();
  sdStopTimelapse();
  setStatusLed(false);
  Serial.flush();
  delay(100);
  ESP.restart();
}

// ============================================================================
// Host Serial Command Listener (PING_ESP32CAM & diagnostics)
// ============================================================================
void handleSerialCommand(char* rawLine) {
  // Trim leading whitespace
  char* cmd = rawLine;
  while (*cmd == ' ' || *cmd == '\t' || *cmd == '\r' || *cmd == '\n') {
    ++cmd;
  }

  // Trim trailing whitespace
  size_t len = strlen(cmd);
  while (len > 0 && (cmd[len - 1] == ' ' || cmd[len - 1] == '\t' ||
                     cmd[len - 1] == '\r' || cmd[len - 1] == '\n')) {
    cmd[--len] = '\0';
  }

  if (len == 0) {
    return;
  }

  if (strcmp(cmd, "PING_ESP32CAM") == 0) {
    // Immediate machine-parseable network beacon for Mac Bridge Serial Discovery
    wifiPrintSerialBeacon();
    Serial.flush();
    return;
  }

  if (strcmp(cmd, "STATUS_ESP32CAM") == 0) {
    wifiPrintSerialBeacon();
    if (STATE_LOCK_MS(50)) {
      Serial.printf(
          "[ESP32CAM_SYS] uptime_ms=%llu heap=%lu psram=%lu/%lu cpu=%luMHz temp=%.1fC "
          "cam=%s sd=%s rec=%s\n",
          static_cast<unsigned long long>(g_state.system.uptime_ms),
          static_cast<unsigned long>(g_state.system.free_heap),
          static_cast<unsigned long>(g_state.system.free_psram),
          static_cast<unsigned long>(g_state.system.total_psram),
          static_cast<unsigned long>(g_state.system.cpu_mhz),
          g_state.system.temp_c,
          g_state.camera.ready ? "ok" : "err",
          g_state.sd.mounted ? "mounted" : "none",
          (g_state.sd.recording || g_state.sd.timelapse_active) ? g_state.sd.record_mode : "idle");
      STATE_UNLOCK();
    }
    Serial.flush();
    return;
  }

  if (strcmp(cmd, "RECONNECT_WIFI") == 0) {
    wifiForceReconnect();
    return;
  }

  if (strcmp(cmd, "REBOOT_ESP32CAM") == 0) {
    executeCleanReboot();
    return;
  }
}

void pollSerialCommands() {
  while (Serial.available() > 0) {
    const int ch = Serial.read();
    if (ch < 0) {
      break;
    }

    if (ch == '\n' || ch == '\r') {
      if (s_serialLen > 0 && !s_serialOverflow) {
        s_serialBuf[s_serialLen] = '\0';
        handleSerialCommand(s_serialBuf);
      }
      s_serialLen = 0;
      s_serialOverflow = false;
      continue;
    }

    if (s_serialLen < (kSerialCmdBufSize - 1)) {
      s_serialBuf[s_serialLen++] = static_cast<char>(ch);
    } else {
      s_serialOverflow = true;
    }
  }
}

}  // namespace

bool systemSetStatusLedMode(const char* mode) {
  if (mode == nullptr) return false;
  String m(mode);
  m.trim();
  m.toLowerCase();
  if (m != "auto" && m != "on" && m != "off" && m != "blink") {
    return false;
  }

  WITH_STATE_LOCK({
    snprintf(g_state.system.status_led_mode, sizeof(g_state.system.status_led_mode),
             "%s", m.c_str());
  });

  Preferences prefs;
  if (prefs.begin(NVS_NAMESPACE, false)) {
    prefs.putString("led_mode", m);
    prefs.end();
  }

  updateStatusLed(millis());
  return true;
}

// ============================================================================
// Arduino Entry Points
// ============================================================================
void setup() {
  // 1. Disable brownout detector before high-current Wi-Fi / Camera initialization
  WRITE_PERI_REG(RTC_CNTL_BROWN_OUT_REG, 0);

  // 2. Initialize Serial console
  Serial.begin(SERIAL_BAUD);
  Serial.setTimeout(50);
  delay(150);

  // 3. Configure onboard Status LED (GPIO 33, active LOW)
  pinMode(STATUS_LED_PIN, OUTPUT);
  setStatusLed(true);

  Serial.println();
  Serial.println("============================================================");
  Serial.printf("  %s v%s — Device ID: %s\n", FW_BUILD_NAME, FW_VERSION, DEVICE_ID);
  Serial.printf("  Target MAC: %s | Hostname: %s.local\n", TARGET_MAC, DEVICE_HOSTNAME);
  Serial.printf("  CPU: %lu MHz | Heap: %lu B | PSRAM: %s (%lu B)\n",
                static_cast<unsigned long>(ESP.getCpuFreqMHz()),
                static_cast<unsigned long>(ESP.getFreeHeap()),
                psramFound() ? "OK" : "NONE",
                static_cast<unsigned long>(psramFound() ? ESP.getPsramSize() : 0U));
  Serial.println("============================================================");

  // 4. Initialize shared AppState mutex & baseline fields
  if (!appStateInitMutex()) {
    Serial.println("[Main] FATAL: Failed to create g_stateMutex!");
  }
  WITH_STATE_LOCK({
    snprintf(g_state.device_id, sizeof(g_state.device_id), "%s", DEVICE_ID);
    snprintf(g_state.mac, sizeof(g_state.mac), "%s", TARGET_MAC);
    g_state.system.reboot_requested = false;
  });
  loadStatusLedModeFromNvs();

  // 5. Configure ESP-IDF 5.x Task Watchdog (25s timeout)
  initWatchdog();

  // 6. Boot Sequence
  //    Step 1: Camera Engine & Zero-Stutter Frame Broker
  Serial.println("[Main] [1/5] Initializing Camera...");
  const bool camOk = cameraInit();
  if (camOk) {
    cameraStartTask();
    Serial.println("[Main] [1/5] Camera ready & capture task started");
  } else {
    Serial.println("[Main] [1/5] WARNING: Camera initialization failed (API remains online)");
  }
  feedWatchdog();

  //    Step 2: SD_MMC 1-Bit Storage & Recorder Task
  Serial.println("[Main] [2/5] Initializing SD_MMC (1-bit mode)...");
  const bool sdOk = sdInit();
  const bool sdTaskOk = sdStartTask();
  Serial.printf("[Main] [2/5] SD mounted=%s | recorder task=%s\n",
                sdOk ? "true" : "false",
                sdTaskOk ? "started" : "failed");
  feedWatchdog();

  //    Step 3: HW-508 Audio / Buzzer Engine
  Serial.println("[Main] [3/5] Initializing HW-508 Audio Engine...");
  const bool audioOk = audioInit();
  if (audioOk) {
    audioStartTask();
    Serial.println("[Main] [3/5] Audio engine ready & background task started");
  } else {
    Serial.println("[Main] [3/5] WARNING: Audio engine init failed");
  }
  feedWatchdog();

  //    Step 4: Wi-Fi Manager (BSSID-pinned STA + Rescue AP + mDNS + UDP Beacon)
  Serial.println("[Main] [4/5] Initializing Wi-Fi Manager...");
  wifiManagerInit();
  feedWatchdog();

  //    Step 5: Dual HTTP/WS Servers (Port 80 API/UI + Port 81 MJPEG/Audio WS)
  Serial.println("[Main] [5/5] Starting Web Servers (Ports 80 & 81)...");
  webServerInit();
  tunnelClientInit();
  tunnelClientStartTask();
  feedWatchdog();

  // Populate initial system telemetry & emit immediate boot serial beacon
  updateSystemTelemetry(true);
  s_lastTelemetryMs = millis();
  wifiPrintSerialBeacon();

  Serial.println("[Main] Boot sequence complete. Entering runtime loop.");
}

void loop() {
  const uint32_t nowMs = millis();

  // 1. Non-blocking Serial command listener (responds immediately to PING_ESP32CAM)
  pollSerialCommands();

  // 2. Drive Wi-Fi state machine, mDNS, UDP discovery beacon, and 10s serial beacon
  wifiManagerTick();

  // 3. Periodically update system telemetry (uptime, heap, PSRAM, CPU MHz, temp_c)
  if (nowMs - s_lastTelemetryMs >= kTelemetryIntervalMs) {
    s_lastTelemetryMs = nowMs;
    updateSystemTelemetry(false);
  }

  // 4. Honor deferred clean reboot requests (e.g., POST /api/system/reboot)
  bool rebootRequested = false;
  if (STATE_LOCK_MS(10)) {
    rebootRequested = g_state.system.reboot_requested;
    STATE_UNLOCK();
  }
  if (rebootRequested) {
    if (!s_rebootPending) {
      s_rebootPending = true;
      s_rebootScheduledAtMs = nowMs;
      Serial.println("[Main] Reboot requested — draining active responses...");
    } else if (nowMs - s_rebootScheduledAtMs >= kRebootGraceDelayMs) {
      executeCleanReboot();
    }
  }

  // 5. Update Status LED (double-blink=recording, fast=connecting, heartbeat=connected)
  updateStatusLed(nowMs);

  // 6. Reset Task Watchdog & yield briefly to FreeRTOS scheduler
  feedWatchdog();
  delay(10);
}

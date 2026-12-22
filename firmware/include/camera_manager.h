#pragma once

#include <Arduino.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "app_state.h"
#include "config.h"
#include "esp_camera.h"

// ============================================================================
// ESP32-CAM Zero-Stutter Camera Engine & Thread-Safe Frame Broker
// ============================================================================

/**
 * Initialize OV2640 / OV3660 camera sensor with AI-Thinker pinout, triple
 * PSRAM frame buffering (with graceful DRAM fallback), Flash LED PWM on
 * LEDC Timer 1 / Channel 1, and NVS-persisted sensor preferences.
 */
bool cameraInit();

/**
 * Start the dedicated high-priority capture task on Core 1 that continuously
 * pumps frames from esp_camera into the shared PSRAM Frame Broker.
 * Safe to call multiple times (idempotent).
 */
void cameraStartTask();

/**
 * Stop the capture task cleanly (used before deep sleep or reboot if needed).
 */
void cameraStopTask();

/**
 * Returns true if the camera sensor initialized successfully and is ready.
 */
bool cameraIsReady();

/**
 * Complete OV2640 resolution catalog (FRAMESIZE_96X96 through FRAMESIZE_UXGA).
 * Writes number of entries to *outCount if non-null.
 */
const ResolutionSpec* getResolutionSpecs(size_t* outCount);

/**
 * Look up a ResolutionSpec by framesize enum or case-insensitive name
 * (also accepts "WIDTHxHEIGHT" strings such as "800x600" or "1280x720").
 */
const ResolutionSpec* cameraFindResolutionByFramesize(framesize_t fs);
const ResolutionSpec* cameraFindResolutionByName(const char* name);

/**
 * Serialize the resolution catalog to a JSON array for GET /api/camera/resolutions.
 */
String cameraGetResolutionsJson();

/**
 * Serialize the current camera state to a JSON object matching GET /api/status.
 */
String cameraGetStatusJson();

/**
 * Thread-safe Frame Broker consumer API.
 * Copies the latest JPEG frame into a newly allocated buffer (*outBuf, caller
 * MUST free(*outBuf)).
 *
 * @param outBuf       Receives newly allocated JPEG buffer (PSRAM preferred,
 *                     free() compatible). Set to nullptr on failure.
 * @param outLen       Receives JPEG byte length. Set to 0 on failure.
 * @param outSeq       Optional: receives monotonic sequence number of copied frame.
 * @param waitAfterSeq If 0, returns immediately if any frame exists (or waits for
 *                     first frame). If >0, blocks until a frame strictly newer
 *                     than waitAfterSeq arrives or timeoutMs expires.
 * @param timeoutMs    Maximum wait time in milliseconds.
 * @return true if a valid JPEG frame was copied into *outBuf.
 */
bool cameraCopyLatestFrame(uint8_t** outBuf,
                           size_t* outLen,
                           uint32_t* outSeq = nullptr,
                           uint32_t waitAfterSeq = 0,
                           uint32_t timeoutMs = 1000);

/**
 * Zero-allocation variant for callers that maintain their own reusable buffer.
 */
bool cameraCopyLatestFrameInto(uint8_t* dstBuf,
                               size_t dstCap,
                               size_t* outLen,
                               uint32_t* outSeq = nullptr,
                               uint32_t waitAfterSeq = 0,
                               uint32_t timeoutMs = 1000);

/**
 * Capture a single JPEG frame with optional temporary quality / flash override
 * (useful for high-quality photos or flash snapshots without disrupting streams).
 * Caller MUST free(*outBuf).
 */
bool cameraCaptureSingleJpeg(uint8_t** outBuf,
                             size_t* outLen,
                             int overrideQuality = -1,
                             int flashDuty = -1);

/**
 * Returns the latest frame sequence number and capture timestamp (us since boot).
 */
uint32_t cameraGetLatestSeq();
int64_t cameraGetLatestTimestampUs();

/**
 * Set onboard Flash LED brightness (0..255) via ESP-IDF LEDC Timer 1 / Channel 1
 * (never collides with Camera XCLK Timer 0 / Channel 0 or Audio Channels 2/3).
 */
void cameraSetFlash(uint8_t duty);

/**
 * Apply partial JSON camera configuration immediately (pauses capture safely
 * via mutex for framesize/sensor changes, persists settings to NVS).
 */
bool cameraApplyConfigJson(const String& json);

/**
 * Safe direct setters for framesize and JPEG quality.
 */
bool cameraSetFramesize(framesize_t fs, bool saveToNvs = true);
bool cameraSetQuality(int quality, bool saveToNvs = true);

/**
 * Reset all camera sensor controls to optimal defaults, turn flash off,
 * update g_state.camera, and persist defaults to NVS.
 */
void cameraResetDefaults();

/**
 * Persist / restore camera preferences in NVS.
 */
void cameraSavePrefs();
void cameraLoadPrefs();

/**
 * Track active MJPEG stream clients safely in g_state.camera.stream_clients.
 */
void cameraOnStreamClientChange(int delta);

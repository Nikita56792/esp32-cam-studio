#pragma once

#include <Arduino.h>
#include <FS.h>
#include <stddef.h>
#include <stdint.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

// Global mutex protecting all SD_MMC filesystem operations so file listing,
// downloads, formatting, and active AVI/timelapse recording never collide.
extern SemaphoreHandle_t sdMutex;

// Optional frame provider callback so camera_manager's frame broker can supply
// JPEG frames directly without competing for esp_camera_fb_get().
// Must allocate or copy into a buffer allocated with malloc()/ps_malloc() (freed
// by caller via free()), or return false on failure.
typedef bool (*SdFrameProviderFn)(uint8_t** outBuf, size_t* outLen,
                                  uint16_t* outWidth, uint16_t* outHeight,
                                  bool useFlash, int quality);

// ============================================================================
// Lifecycle, Mount & Locking
// ============================================================================
bool sdInit();
bool sdMount();
void sdUnmount();
bool sdIsMounted();
void sdRefreshStats();
String sdStatusJson();

// Starts the dedicated FreeRTOS sdRecorderTask (safe to call once at boot).
bool sdStartTask();

// Optionally register a camera frame broker callback (defaults to esp_camera_fb_get).
void sdSetFrameProvider(SdFrameProviderFn fn);

// Thread-safe locking helpers for chunked HTTP streaming in web_server.cpp.
bool sdLock(uint32_t timeoutMs = 5000);
void sdUnlock();

// ============================================================================
// Real FAT32 Card Format
// ============================================================================
bool sdFormatCard(String& errOut);

// ============================================================================
// Path Utilities, Directory Listing & File Operations
// ============================================================================
bool sdSanitizePath(const String& rawPath, String& cleanPath);
String sdGetContentType(const String& path);

String sdListDirJson(const String& path);
bool sdDeletePath(const String& path, String* errOut = nullptr);
bool sdMkdir(const String& path, String* errOut = nullptr);

// Caller MUST hold sdLock() while opening, reading chunks, and closing the File,
// then call sdUnlock(). Blocks path traversal ("..") and directories.
File sdOpenFileForRead(const String& path);

// Saves an already-captured JPEG buffer to SD (e.g. for /api/snapshot?save=sd).
bool sdSaveJpegBuffer(const uint8_t* data, size_t len,
                      const String& folder, const String& prefix,
                      String& outPath, String* errOut = nullptr);

// ============================================================================
// Photo Capture
// ============================================================================
bool sdCapturePhoto(const String& folder, const String& prefix,
                    bool useFlash, int quality,
                    String& outPath, size_t& outSize,
                    String* errOut = nullptr);

// ============================================================================
// Playable MJPEG AVI Video Recorder
// ============================================================================
bool sdStartVideo(int fps = 10, uint32_t maxDurationSec = 0,
                  int quality = 0, const String& prefix = "VID",
                  String* outPath = nullptr, String* errOut = nullptr);
bool sdStopVideo(String* outPath = nullptr, uint32_t* outFrames = nullptr);

// ============================================================================
// Timelapse Engine ("folder" numbered JPEGs OR "avi" playable timelapse)
// ============================================================================
bool sdStartTimelapse(uint32_t intervalMs = 5000, uint32_t maxFrames = 0,
                      uint32_t durationSec = 0, int quality = 0,
                      const String& mode = "folder", const String& prefix = "TL",
                      bool useFlash = false,
                      String* outTarget = nullptr, String* errOut = nullptr);
bool sdStopTimelapse(String* outTarget = nullptr, uint32_t* outCount = nullptr);

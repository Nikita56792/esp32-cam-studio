#include "sd_manager.h"

#include <SD_MMC.h>
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <vector>

#include "app_state.h"
#include "camera_manager.h"
#include "config.h"
#include "driver/sdmmc_host.h"
#include "esp_camera.h"
#include "esp_heap_caps.h"
#include "ff.h"

// ============================================================================
// Globals & Constants
// ============================================================================
SemaphoreHandle_t sdMutex = nullptr;

static TaskHandle_t s_recorderTaskHandle = nullptr;
static SdFrameProviderFn s_frameProvider = nullptr;
static uint32_t s_fileSeqCounter = 1;

static constexpr size_t kAviHeaderSize = 224;
static constexpr size_t kAviIdxInitCap = 2048;
static constexpr size_t kAviIdxMaxCap = 65536;
static constexpr uint32_t kAviTimelapsePlaybackFps = 15;
static constexpr int kMaxDeleteDepth = 8;

// ============================================================================
// AVI Index Entry & Recorder Context
// ============================================================================
struct AviIdxEntry {
  uint32_t offset;  // Offset relative to "movi" FourCC (first chunk = 4)
  uint32_t size;    // Unpadded JPEG payload length
};

enum RecorderMode : uint8_t {
  REC_IDLE = 0,
  REC_VIDEO = 1,
  REC_TIMELAPSE_FOLDER = 2,
  REC_TIMELAPSE_AVI = 3,
};

struct AviWriter {
  File file;
  AviIdxEntry* idx = nullptr;
  size_t idxCount = 0;
  size_t idxCap = 0;
  uint32_t moviDataBytes = 0;
  uint32_t maxFrameSize = 0;
  uint16_t width = 800;
  uint16_t height = 600;
  bool dimensionsLocked = false;
  bool isOpen = false;
};

struct RecorderContext {
  RecorderMode mode = REC_IDLE;
  bool stopRequested = false;
  bool active = false;
  bool starting = false;

  // Config
  int targetFps = 10;
  uint32_t maxDurationSec = 0;
  uint32_t intervalMs = 5000;
  uint32_t maxFrames = 0;
  int quality = 0;
  bool useFlash = false;

  // Runtime tracking (fixed buffers so cross-thread copies never heap-allocate under lock)
  char targetPath[160] = "";
  uint32_t startMs = 0;
  uint32_t lastCaptureMs = 0;
  uint32_t frameCount = 0;
  uint32_t lastFrameSeq = 0;

  // Output summary retained after stop
  char lastCompletedPath[160] = "";
  uint32_t lastCompletedFrames = 0;

  // AVI writer state (used in REC_VIDEO and REC_TIMELAPSE_AVI)
  AviWriter avi;
};

static RecorderContext s_rec;
static SemaphoreHandle_t s_recMutex = nullptr;

static bool sdRecLock(uint32_t timeoutMs = 2000) {
  if (s_recMutex == nullptr) {
    s_recMutex = xSemaphoreCreateMutex();
    if (s_recMutex == nullptr) {
      return false;
    }
  }
  return xSemaphoreTake(s_recMutex, pdMS_TO_TICKS(timeoutMs)) == pdTRUE;
}

static void sdRecUnlock() {
  if (s_recMutex != nullptr) {
    xSemaphoreGive(s_recMutex);
  }
}

// ============================================================================
// Little-Endian & JSON Helpers
// ============================================================================
static inline void putLe16(uint8_t* dst, uint16_t v) {
  dst[0] = (uint8_t)(v & 0xFF);
  dst[1] = (uint8_t)((v >> 8) & 0xFF);
}

static inline void putLe32(uint8_t* dst, uint32_t v) {
  dst[0] = (uint8_t)(v & 0xFF);
  dst[1] = (uint8_t)((v >> 8) & 0xFF);
  dst[2] = (uint8_t)((v >> 16) & 0xFF);
  dst[3] = (uint8_t)((v >> 24) & 0xFF);
}

static inline void putFourCC(uint8_t* dst, const char* cc) {
  dst[0] = (uint8_t)cc[0];
  dst[1] = (uint8_t)cc[1];
  dst[2] = (uint8_t)cc[2];
  dst[3] = (uint8_t)cc[3];
}

static String jsonEscape(const String& in) {
  String out;
  out.reserve(in.length() + 8);
  for (size_t i = 0; i < in.length(); ++i) {
    char c = in[i];
    switch (c) {
      case '\"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if ((uint8_t)c < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", (unsigned)(uint8_t)c);
          out += buf;
        } else {
          out += c;
        }
        break;
    }
  }
  return out;
}

static void* allocPreferPsram(size_t bytes) {
  void* p = nullptr;
  if (psramFound()) {
    p = ps_malloc(bytes);
  }
  if (!p) {
    p = malloc(bytes);
  }
  return p;
}

static void* reallocPreferPsram(void* ptr, size_t bytes) {
  void* p = nullptr;
  if (psramFound()) {
    p = ps_realloc(ptr, bytes);
  }
  if (!p) {
    p = realloc(ptr, bytes);
  }
  return p;
}

// Parse width/height from JPEG SOF0/SOF1/SOF2 marker so AVI headers always match.
static bool parseJpegDimensions(const uint8_t* buf, size_t len,
                                uint16_t& outW, uint16_t& outH) {
  if (!buf || len < 16 || buf[0] != 0xFF || buf[1] != 0xD8) {
    return false;
  }
  size_t i = 2;
  while (i + 9 < len) {
    if (buf[i] != 0xFF) {
      ++i;
      continue;
    }
    while (i < len && buf[i] == 0xFF) {
      ++i;
    }
    if (i >= len) break;
    uint8_t marker = buf[i++];
    if (marker == 0xD9 || marker == 0xDA) {
      break;  // EOI or SOS
    }
    if (marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
      continue;  // Standalone markers without length
    }
    if (i + 2 > len) break;
    uint16_t segLen = ((uint16_t)buf[i] << 8) | buf[i + 1];
    if (segLen < 2 || i + segLen > len) break;
    if (marker == 0xC0 || marker == 0xC1 || marker == 0xC2) {
      if (segLen >= 7) {
        outH = ((uint16_t)buf[i + 3] << 8) | buf[i + 4];
        outW = ((uint16_t)buf[i + 5] << 8) | buf[i + 6];
        return (outW > 0 && outH > 0);
      }
    }
    i += segLen;
  }
  return false;
}

static String sanitizeNamePrefix(const String& raw, const char* fallback) {
  String out;
  out.reserve(raw.length());
  for (size_t i = 0; i < raw.length() && out.length() < 24; ++i) {
    char c = raw[i];
    if (isalnum((unsigned char)c) || c == '_' || c == '-') {
      out += c;
    }
  }
  if (out.isEmpty()) {
    out = fallback;
  }
  return out;
}

static const char* cardTypeToString(sdcard_type_t type) {
  switch (type) {
    case CARD_MMC:  return "MMC";
    case CARD_SD:   return "SD";
    case CARD_SDHC: return "SDHC";
    default:        return "NONE";
  }
}

// ============================================================================
// Path Sanitization & Content Type
// ============================================================================
bool sdSanitizePath(const String& rawPath, String& cleanPath) {
  String p = rawPath;
  p.trim();
  if (p.isEmpty()) {
    cleanPath = "/";
    return true;
  }

  // Reject backslashes and control characters
  for (size_t i = 0; i < p.length(); ++i) {
    unsigned char c = (unsigned char)p[i];
    if (c < 0x20 || c == '\\') {
      return false;
    }
  }

  if (p[0] != '/') {
    p = "/" + p;
  }

  // Collapse repeated slashes and validate every path segment
  String normalized = "";
  size_t i = 0;
  while (i < p.length()) {
    while (i < p.length() && p[i] == '/') {
      ++i;
    }
    if (i >= p.length()) break;
    size_t start = i;
    while (i < p.length() && p[i] != '/') {
      ++i;
    }
    String seg = p.substring(start, i);
    if (seg == "..") {
      return false;  // Path traversal blocked
    }
    if (seg == ".") {
      continue;
    }
    normalized += "/";
    normalized += seg;
  }

  if (normalized.isEmpty()) {
    normalized = "/";
  }
  cleanPath = normalized;
  return true;
}

String sdGetContentType(const String& path) {
  String lower = path;
  lower.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".avi")) return "video/x-msvideo";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".mjpg") || lower.endsWith(".mjpeg")) return "video/x-motion-jpeg";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".txt") || lower.endsWith(".log") || lower.endsWith(".csv")) {
    return "text/plain";
  }
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  return "application/octet-stream";
}

// ============================================================================
// Locking Helpers
// ============================================================================
bool sdLock(uint32_t timeoutMs) {
  if (sdMutex == nullptr) {
    sdMutex = xSemaphoreCreateMutex();
    if (sdMutex == nullptr) {
      return false;
    }
  }
  return xSemaphoreTake(sdMutex, pdMS_TO_TICKS(timeoutMs)) == pdTRUE;
}

void sdUnlock() {
  if (sdMutex != nullptr) {
    xSemaphoreGive(sdMutex);
  }
}

void sdSetFrameProvider(SdFrameProviderFn fn) {
  s_frameProvider = fn;
}

// ============================================================================
// Internal Locked Filesystem Helpers (Caller MUST hold sdMutex)
// ============================================================================
static bool mkdirRecursiveLocked(const String& cleanPath) {
  if (cleanPath == "/" || cleanPath.isEmpty()) {
    return true;
  }
  if (SD_MMC.exists(cleanPath.c_str())) {
    File f = SD_MMC.open(cleanPath.c_str());
    bool isDir = f && f.isDirectory();
    if (f) f.close();
    return isDir;
  }

  String cur = "";
  size_t i = 1;  // skip leading '/'
  while (i <= cleanPath.length()) {
    int slash = cleanPath.indexOf('/', i);
    String part = (slash < 0) ? cleanPath.substring(i) : cleanPath.substring(i, slash);
    if (!part.isEmpty()) {
      cur += "/";
      cur += part;
      if (!SD_MMC.exists(cur.c_str())) {
        if (!SD_MMC.mkdir(cur.c_str())) {
          return false;
        }
      }
    }
    if (slash < 0) break;
    i = (size_t)slash + 1;
  }
  return true;
}

static void ensureDefaultDirsLocked() {
  mkdirRecursiveLocked(SD_DIR_PHOTOS);
  mkdirRecursiveLocked(SD_DIR_VIDEOS);
  mkdirRecursiveLocked(SD_DIR_TIMELAPSES);
}

static void refreshStatsLocked(bool mounted) {
  uint32_t totalMb = 0;
  uint32_t usedMb = 0;
  uint32_t freeMb = 0;
  const char* typeStr = "NONE";

  if (mounted) {
    sdcard_type_t ct = SD_MMC.cardType();
    if (ct == CARD_NONE) {
      mounted = false;
    } else {
      typeStr = cardTypeToString(ct);
      uint64_t totalB = SD_MMC.totalBytes();
      uint64_t usedB = SD_MMC.usedBytes();
      uint64_t freeB = (totalB >= usedB) ? (totalB - usedB) : 0;
      totalMb = (uint32_t)(totalB / (1024ULL * 1024ULL));
      usedMb = (uint32_t)(usedB / (1024ULL * 1024ULL));
      freeMb = (uint32_t)(freeB / (1024ULL * 1024ULL));
    }
  }

  WITH_STATE_LOCK({
    g_state.sd.mounted = mounted;
    strlcpy(g_state.sd.card_type, typeStr, sizeof(g_state.sd.card_type));
    g_state.sd.total_mb = totalMb;
    g_state.sd.used_mb = usedMb;
    g_state.sd.free_mb = freeMb;
  });
}

static bool deleteRecursiveLocked(const String& path, int depth) {
  if (depth > kMaxDeleteDepth) {
    return false;
  }
  if (!SD_MMC.exists(path.c_str())) {
    return false;
  }

  File entry = SD_MMC.open(path.c_str());
  if (!entry) {
    return false;
  }
  bool isDir = entry.isDirectory();
  if (!isDir) {
    entry.close();
    return SD_MMC.remove(path.c_str());
  }

  // Collect child paths before deleting so directory iteration isn't invalidated.
  std::vector<String> childPaths;
  std::vector<bool> childIsDir;
  File child = entry.openNextFile();
  while (child) {
    String childName = String(child.name());
    int lastSlash = childName.lastIndexOf('/');
    if (lastSlash >= 0) {
      childName = childName.substring(lastSlash + 1);
    }
    if (!childName.isEmpty() && childName != "." && childName != "..") {
      String fullChild = (path == "/") ? ("/" + childName) : (path + "/" + childName);
      childPaths.push_back(fullChild);
      childIsDir.push_back(child.isDirectory());
    }
    child.close();
    child = entry.openNextFile();
  }
  entry.close();

  for (size_t i = 0; i < childPaths.size(); ++i) {
    if (childIsDir[i]) {
      if (!deleteRecursiveLocked(childPaths[i], depth + 1)) {
        return false;
      }
    } else {
      if (!SD_MMC.remove(childPaths[i].c_str())) {
        return false;
      }
    }
  }
  return SD_MMC.rmdir(path.c_str());
}

static String generateUniquePathLocked(const String& folder, const String& prefix,
                                       const char* ext) {
  uint32_t sec = millis() / 1000UL;
  for (int attempt = 0; attempt < 200; ++attempt) {
    uint32_t seq = s_fileSeqCounter++;
    char buf[160];
    if (ext && ext[0] != '\0') {
      snprintf(buf, sizeof(buf), "%s/%s_%lu_%04lu%s",
               folder.c_str(), prefix.c_str(),
               (unsigned long)sec, (unsigned long)seq, ext);
    } else {
      snprintf(buf, sizeof(buf), "%s/%s_%lu_%04lu",
               folder.c_str(), prefix.c_str(),
               (unsigned long)sec, (unsigned long)seq);
    }
    if (!SD_MMC.exists(buf)) {
      return String(buf);
    }
  }
  char fallback[160];
  snprintf(fallback, sizeof(fallback), "%s/%s_%lu%s",
           folder.c_str(), prefix.c_str(), (unsigned long)millis(),
           ext ? ext : "");
  return String(fallback);
}

// ============================================================================
// Camera Frame Acquisition Helper (Uses camera_manager zero-stutter broker!)
// ============================================================================
static bool acquireJpegFrame(uint8_t** outBuf, size_t* outLen,
                             uint16_t* outW, uint16_t* outH,
                             bool useFlash, int quality,
                             uint32_t* inOutSeq = nullptr) {
  if (!outBuf || !outLen) return false;
  *outBuf = nullptr;
  *outLen = 0;

  if (s_frameProvider != nullptr) {
    return s_frameProvider(outBuf, outLen, outW, outH, useFlash, quality);
  }

  bool ok = false;
  const int overrideQ = (quality >= 4 && quality <= 63) ? quality : -1;
  const int flashDuty = useFlash ? 220 : -1;

  if (useFlash || overrideQ >= 0) {
    // Use single-frame capture path so flash LED (Timer 1 / Channel 1) and
    // temporary quality overrides synchronize safely with camera_manager.
    ok = cameraCaptureSingleJpeg(outBuf, outLen, overrideQ, flashDuty);
    if (ok && inOutSeq) {
      *inOutSeq = cameraGetLatestSeq();
    }
  } else {
    // Pull directly from the zero-stutter PSRAM Frame Broker so live /stream
    // and SD recording run simultaneously with zero DMA contention.
    uint32_t waitAfter = inOutSeq ? *inOutSeq : 0;
    uint32_t seq = 0;
    ok = cameraCopyLatestFrame(outBuf, outLen, &seq, waitAfter, 1000);
    if (ok && inOutSeq) {
      *inOutSeq = seq;
    }
  }

  if (!ok || *outBuf == nullptr || *outLen == 0) {
    if (*outBuf) {
      free(*outBuf);
      *outBuf = nullptr;
    }
    *outLen = 0;
    return false;
  }

  uint16_t w = 0, h = 0;
  if (!parseJpegDimensions(*outBuf, *outLen, w, h)) {
    WITH_STATE_LOCK({
      w = g_state.camera.width;
      h = g_state.camera.height;
    });
  }
  if (outW) *outW = w;
  if (outH) *outH = h;
  return true;
}

// ============================================================================
// Playable RIFF/AVI MJPEG Writer
// ============================================================================
static void buildAviHeader(uint8_t hdr[kAviHeaderSize],
                           uint32_t riffSize,
                           uint32_t moviSize,
                           uint32_t frameCount,
                           uint32_t maxFrameSize,
                           uint16_t width,
                           uint16_t height,
                           float fps) {
  memset(hdr, 0, kAviHeaderSize);
  if (fps < 0.25f) fps = 1.0f;
  if (fps > 60.0f) fps = 60.0f;
  if (width == 0) width = 800;
  if (height == 0) height = 600;
  if (maxFrameSize == 0) maxFrameSize = 65536;

  uint32_t usPerFrame = (uint32_t)(1000000.0f / fps + 0.5f);
  uint32_t dwScale = 1000;
  uint32_t dwRate = (uint32_t)(fps * 1000.0f + 0.5f);
  uint32_t maxBytesPerSec = (uint32_t)((double)maxFrameSize * (double)fps);
  uint32_t imgSize = (uint32_t)width * (uint32_t)height * 3UL;

  // 0..11: RIFF header
  putFourCC(hdr + 0, "RIFF");
  putLe32(hdr + 4, riffSize);
  putFourCC(hdr + 8, "AVI ");

  // 12..23: LIST hdrl (size = 4 + 64 + 124 = 192)
  putFourCC(hdr + 12, "LIST");
  putLe32(hdr + 16, 192);
  putFourCC(hdr + 20, "hdrl");

  // 24..87: avih chunk (8 + 56 = 64)
  putFourCC(hdr + 24, "avih");
  putLe32(hdr + 28, 56);
  putLe32(hdr + 32, usPerFrame);        // dwMicroSecPerFrame
  putLe32(hdr + 36, maxBytesPerSec);    // dwMaxBytesPerSec
  putLe32(hdr + 40, 0);                 // dwPaddingGranularity
  putLe32(hdr + 44, 0x00000010);        // dwFlags = AVIF_HASINDEX
  putLe32(hdr + 48, frameCount);        // dwTotalFrames
  putLe32(hdr + 52, 0);                 // dwInitialFrames
  putLe32(hdr + 56, 1);                 // dwStreams
  putLe32(hdr + 60, maxFrameSize);      // dwSuggestedBufferSize
  putLe32(hdr + 64, width);             // dwWidth
  putLe32(hdr + 68, height);            // dwHeight
  // 72..87: dwReserved[4] = 0

  // 88..99: LIST strl (size = 4 + 64 + 48 = 116)
  putFourCC(hdr + 88, "LIST");
  putLe32(hdr + 92, 116);
  putFourCC(hdr + 96, "strl");

  // 100..163: strh chunk (8 + 56 = 64)
  putFourCC(hdr + 100, "strh");
  putLe32(hdr + 104, 56);
  putFourCC(hdr + 108, "vids");         // fccType
  putFourCC(hdr + 112, "MJPG");         // fccHandler
  putLe32(hdr + 116, 0);                // dwFlags
  putLe16(hdr + 120, 0);                // wPriority
  putLe16(hdr + 122, 0);                // wLanguage
  putLe32(hdr + 124, 0);                // dwInitialFrames
  putLe32(hdr + 128, dwScale);          // dwScale
  putLe32(hdr + 132, dwRate);           // dwRate
  putLe32(hdr + 136, 0);                // dwStart
  putLe32(hdr + 140, frameCount);       // dwLength
  putLe32(hdr + 144, maxFrameSize);     // dwSuggestedBufferSize
  putLe32(hdr + 148, 0xFFFFFFFF);       // dwQuality (default)
  putLe32(hdr + 152, 0);                // dwSampleSize
  putLe16(hdr + 156, 0);                // rcFrame.left
  putLe16(hdr + 158, 0);                // rcFrame.top
  putLe16(hdr + 160, width);            // rcFrame.right
  putLe16(hdr + 162, height);           // rcFrame.bottom

  // 164..211: strf chunk (8 + 40 = 48, BITMAPINFOHEADER)
  putFourCC(hdr + 164, "strf");
  putLe32(hdr + 168, 40);
  putLe32(hdr + 172, 40);               // biSize
  putLe32(hdr + 176, width);            // biWidth
  putLe32(hdr + 180, height);           // biHeight
  putLe16(hdr + 184, 1);                // biPlanes
  putLe16(hdr + 186, 24);               // biBitCount
  putFourCC(hdr + 188, "MJPG");         // biCompression
  putLe32(hdr + 192, imgSize);          // biSizeImage
  putLe32(hdr + 196, 0);                // biXPelsPerMeter
  putLe32(hdr + 200, 0);                // biYPelsPerMeter
  putLe32(hdr + 204, 0);                // biClrUsed
  putLe32(hdr + 208, 0);                // biClrImportant

  // 212..223: LIST movi header
  putFourCC(hdr + 212, "LIST");
  putLe32(hdr + 216, moviSize);
  putFourCC(hdr + 220, "movi");
}

static bool aviOpenLocked(AviWriter& avi, const String& path,
                          uint16_t initW, uint16_t initH, float initFps) {
  avi.file = SD_MMC.open(path.c_str(), FILE_WRITE);
  if (!avi.file) {
    return false;
  }

  avi.idxCap = kAviIdxInitCap;
  avi.idxCount = 0;
  avi.idx = (AviIdxEntry*)allocPreferPsram(avi.idxCap * sizeof(AviIdxEntry));
  if (!avi.idx) {
    avi.idxCap = 0;
  }

  avi.moviDataBytes = 0;
  avi.maxFrameSize = 0;
  avi.width = (initW > 0) ? initW : 800;
  avi.height = (initH > 0) ? initH : 600;
  avi.dimensionsLocked = false;

  uint8_t hdr[kAviHeaderSize];
  buildAviHeader(hdr, kAviHeaderSize - 8, 4, 0, 65536, avi.width, avi.height, initFps);
  if (avi.file.write(hdr, kAviHeaderSize) != kAviHeaderSize) {
    avi.file.close();
    if (avi.idx) {
      free(avi.idx);
      avi.idx = nullptr;
    }
    avi.idxCap = 0;
    return false;
  }
  avi.file.flush();
  avi.isOpen = true;
  return true;
}

static bool aviWriteFrameLocked(AviWriter& avi, const uint8_t* jpeg, size_t len,
                                uint16_t frameW, uint16_t frameH, bool flushNow) {
  if (!avi.isOpen || !avi.file || !jpeg || len == 0) {
    return false;
  }

  if (!avi.dimensionsLocked) {
    uint16_t parsedW = 0, parsedH = 0;
    if (parseJpegDimensions(jpeg, len, parsedW, parsedH)) {
      avi.width = parsedW;
      avi.height = parsedH;
      avi.dimensionsLocked = true;
    } else if (frameW > 0 && frameH > 0) {
      avi.width = frameW;
      avi.height = frameH;
      avi.dimensionsLocked = true;
    }
  }

  // Offset relative to "movi" FourCC at file offset 220 (first chunk = 4)
  uint32_t relOffset = 4 + avi.moviDataBytes;

  uint8_t chunkHdr[8];
  putFourCC(chunkHdr + 0, "00dc");
  putLe32(chunkHdr + 4, (uint32_t)len);

  if (avi.file.write(chunkHdr, 8) != 8) {
    return false;
  }
  if (avi.file.write(jpeg, len) != len) {
    return false;
  }

  uint32_t pad = (uint32_t)(len & 1U);
  if (pad) {
    uint8_t zero = 0;
    if (avi.file.write(&zero, 1) != 1) {
      return false;
    }
  }

  avi.moviDataBytes += (8U + (uint32_t)len + pad);
  if (len > avi.maxFrameSize) {
    avi.maxFrameSize = (uint32_t)len;
  }

  // Append to in-memory PSRAM index
  if (avi.idx) {
    if (avi.idxCount >= avi.idxCap && avi.idxCap < kAviIdxMaxCap) {
      size_t newCap = avi.idxCap * 2;
      if (newCap > kAviIdxMaxCap) newCap = kAviIdxMaxCap;
      AviIdxEntry* grown = (AviIdxEntry*)reallocPreferPsram(
          avi.idx, newCap * sizeof(AviIdxEntry));
      if (grown) {
        avi.idx = grown;
        avi.idxCap = newCap;
      }
    }
    if (avi.idxCount < avi.idxCap) {
      avi.idx[avi.idxCount].offset = relOffset;
      avi.idx[avi.idxCount].size = (uint32_t)len;
      avi.idxCount++;
    }
  }

  if (flushNow) {
    avi.file.flush();
  }
  return true;
}

static void aviFinalizeLocked(AviWriter& avi, uint32_t totalFrames, float finalFps) {
  if (!avi.isOpen) {
    return;
  }

  uint32_t idxEntries = (uint32_t)avi.idxCount;
  uint32_t idxChunkPayload = idxEntries * 16U;
  uint32_t idxChunkTotal = 0;

  if (avi.file && avi.idx && idxEntries > 0) {
    uint8_t idxHdr[8];
    putFourCC(idxHdr + 0, "idx1");
    putLe32(idxHdr + 4, idxChunkPayload);
    if (avi.file.write(idxHdr, 8) == 8) {
      // Write idx1 in 4KB batches (256 entries per batch) for speed
      uint8_t batch[4096];
      size_t writtenEntries = 0;
      while (writtenEntries < idxEntries) {
        size_t chunkCount = idxEntries - writtenEntries;
        if (chunkCount > 256) chunkCount = 256;
        for (size_t i = 0; i < chunkCount; ++i) {
          uint8_t* p = batch + (i * 16);
          putFourCC(p + 0, "00dc");
          putLe32(p + 4, 0x00000010);  // AVIIF_KEYFRAME
          putLe32(p + 8, avi.idx[writtenEntries + i].offset);
          putLe32(p + 12, avi.idx[writtenEntries + i].size);
        }
        if (avi.file.write(batch, chunkCount * 16) != chunkCount * 16) {
          break;
        }
        writtenEntries += chunkCount;
      }
      idxChunkTotal = 8U + (uint32_t)(writtenEntries * 16U);
    }
  }

  if (avi.file) {
    uint32_t totalFileSize = (uint32_t)kAviHeaderSize + avi.moviDataBytes + idxChunkTotal;
    uint32_t riffSize = (totalFileSize >= 8) ? (totalFileSize - 8) : (kAviHeaderSize - 8);
    uint32_t moviSize = 4U + avi.moviDataBytes;
    uint32_t hdrFrames = (idxEntries > 0) ? idxEntries : totalFrames;

    uint8_t hdr[kAviHeaderSize];
    buildAviHeader(hdr, riffSize, moviSize, hdrFrames,
                   avi.maxFrameSize, avi.width, avi.height, finalFps);
    avi.file.seek(0, SeekSet);
    avi.file.write(hdr, kAviHeaderSize);
    avi.file.flush();
    avi.file.close();
  }

  if (avi.idx) {
    free(avi.idx);
    avi.idx = nullptr;
  }
  avi.idxCap = 0;
  avi.idxCount = 0;
  avi.isOpen = false;
}

// ============================================================================
// State Sync Helper for Active Recording / Timelapse
// ============================================================================
static void updateRecordingStateLive(bool active, const char* modeStr,
                                     const String& filePath, uint32_t frames,
                                     uint32_t elapsedS, bool tlActive,
                                     uint32_t tlCount, uint32_t tlIntervalMs,
                                     uint32_t tlTarget) {
  WITH_STATE_LOCK({
    g_state.sd.recording = active;
    strlcpy(g_state.sd.record_mode, modeStr, sizeof(g_state.sd.record_mode));
    strlcpy(g_state.sd.record_file, filePath.c_str(), sizeof(g_state.sd.record_file));
    g_state.sd.record_frames = frames;
    g_state.sd.record_elapsed_s = elapsedS;
    g_state.sd.timelapse_active = tlActive;
    g_state.sd.timelapse_count = tlCount;
    g_state.sd.timelapse_interval_ms = tlIntervalMs;
    g_state.sd.timelapse_target = tlTarget;
  });
}

// ============================================================================
// Lifecycle: sdInit / sdMount / sdUnmount / sdRefreshStats / sdStatusJson
// ============================================================================
bool sdInit() {
  if (sdMutex == nullptr) {
    sdMutex = xSemaphoreCreateMutex();
  }
  if (s_recMutex == nullptr) {
    s_recMutex = xSemaphoreCreateMutex();
  }
  return sdMount();
}

bool sdMount() {
  if (!sdLock(10000)) {
    return false;
  }

  // Always use 1-bit SD_MMC mode so GPIO 4, 12, and 13 remain completely free!
  SD_MMC.end();
  delay(20);
  bool ok = SD_MMC.begin(SD_MOUNT_POINT, true, false, SDMMC_FREQ_DEFAULT, 8);
  if (ok && SD_MMC.cardType() != CARD_NONE) {
    ensureDefaultDirsLocked();
    refreshStatsLocked(true);
    sdUnlock();
    return true;
  }

  SD_MMC.end();
  refreshStatsLocked(false);
  sdUnlock();
  return false;
}

void sdUnmount() {
  sdStopVideo();
  sdStopTimelapse();
  if (!sdLock(10000)) {
    return;
  }
  SD_MMC.end();
  refreshStatsLocked(false);
  sdUnlock();
}

bool sdIsMounted() {
  bool m = false;
  WITH_STATE_LOCK({ m = g_state.sd.mounted; });
  return m;
}

void sdRefreshStats() {
  if (!sdLock(5000)) {
    return;
  }
  bool mounted = (SD_MMC.cardType() != CARD_NONE);
  refreshStatsLocked(mounted);
  sdUnlock();
}

String sdStatusJson() {
  SdState snap;
  WITH_STATE_LOCK({ snap = g_state.sd; });

  String json;
  json.reserve(384);
  json += "{\"mounted\":";
  json += snap.mounted ? "true" : "false";
  json += ",\"card_type\":\"";
  json += jsonEscape(snap.card_type);
  json += "\",\"total_mb\":";
  json += String(snap.total_mb);
  json += ",\"used_mb\":";
  json += String(snap.used_mb);
  json += ",\"free_mb\":";
  json += String(snap.free_mb);
  json += ",\"recording\":";
  json += snap.recording ? "true" : "false";
  json += ",\"record_mode\":\"";
  json += jsonEscape(snap.record_mode);
  json += "\",\"record_file\":\"";
  json += jsonEscape(snap.record_file);
  json += "\",\"record_frames\":";
  json += String(snap.record_frames);
  json += ",\"record_elapsed_s\":";
  json += String(snap.record_elapsed_s);
  json += ",\"timelapse_active\":";
  json += snap.timelapse_active ? "true" : "false";
  json += ",\"timelapse_count\":";
  json += String(snap.timelapse_count);
  json += ",\"timelapse_interval_ms\":";
  json += String(snap.timelapse_interval_ms);
  json += ",\"timelapse_target\":";
  json += String(snap.timelapse_target);
  json += "}";
  return json;
}

// ============================================================================
// REAL FAT32 SD Card Format
// ============================================================================
bool sdFormatCard(String& errOut) {
  errOut = "";

  // 1. Stop any active video or timelapse recording first
  sdStopVideo();
  sdStopTimelapse();

  if (!sdLock(15000)) {
    errOut = "SD busy (lock timeout)";
    return false;
  }

  // Re-verify no recording started while waiting for sdLock
  bool recBusy = false;
  if (sdRecLock(1000)) {
    recBusy = s_rec.active || s_rec.starting;
    sdRecUnlock();
  }
  if (recBusy) {
    sdUnlock();
    errOut = "Cannot format while recording is active";
    return false;
  }

  // 2. Ensure the SD_MMC block driver is initialized on FatFs drive "0:"
  bool driverReady = (SD_MMC.cardType() != CARD_NONE);
  if (!driverReady) {
    SD_MMC.end();
    delay(80);
    driverReady = SD_MMC.begin(SD_MOUNT_POINT, true, false, SDMMC_FREQ_DEFAULT, 8);
    if (!driverReady) {
      // Fallback: unmount + mount with format_if_mount_failed=true (handles unformatted/corrupt cards)
      SD_MMC.end();
      delay(80);
      driverReady = SD_MMC.begin(SD_MOUNT_POINT, true, true, SDMMC_FREQ_DEFAULT, 8);
    }
  }

  if (!driverReady || SD_MMC.cardType() == CARD_NONE) {
    SD_MMC.end();
    refreshStatsLocked(false);
    sdUnlock();
    errOut = "SD card not detected or failed to initialize in 1-bit mode";
    return false;
  }

  // 3. Real FatFs FAT32 format via f_mkfs("0:", &opt, work, 4096)
  void* work = malloc(SD_FATFS_WORKBUF_SIZE);
  if (!work) {
    sdUnlock();
    errOut = "Out of memory allocating FatFs format work buffer";
    return false;
  }

  MKFS_PARM opt = { FM_FAT32, 0, 0, 0, 0 };
  FRESULT fr = f_mkfs("0:", &opt, work, SD_FATFS_WORKBUF_SIZE);
  if (fr == FR_MKFS_ABORTED) {
    // Fallback for tiny cards (<32MB) where FAT32 cluster count is below spec
    MKFS_PARM optAny = { FM_ANY, 0, 0, 0, 0 };
    fr = f_mkfs("0:", &optAny, work, SD_FATFS_WORKBUF_SIZE);
  }
  free(work);

  if (fr != FR_OK) {
    // Attempt clean remount so card isn't left wedged
    SD_MMC.end();
    delay(100);
    bool recovered = SD_MMC.begin(SD_MOUNT_POINT, true, false, SDMMC_FREQ_DEFAULT, 8);
    refreshStatsLocked(recovered);
    sdUnlock();
    errOut = "FatFs f_mkfs failed (code " + String((int)fr) + ")";
    return false;
  }

  // 4. Clean remount so VFS picks up the brand-new FAT32 volume
  SD_MMC.end();
  delay(150);
  bool remounted = SD_MMC.begin(SD_MOUNT_POINT, true, false, SDMMC_FREQ_DEFAULT, 8);
  if (!remounted || SD_MMC.cardType() == CARD_NONE) {
    SD_MMC.end();
    refreshStatsLocked(false);
    sdUnlock();
    errOut = "SD card formatted but failed to remount";
    return false;
  }

  // 5. Recreate default directories & update g_state.sd
  ensureDefaultDirsLocked();
  refreshStatsLocked(true);
  WITH_STATE_LOCK({
    g_state.sd.recording = false;
    strlcpy(g_state.sd.record_mode, "idle", sizeof(g_state.sd.record_mode));
    g_state.sd.record_file[0] = '\0';
    g_state.sd.record_frames = 0;
    g_state.sd.record_elapsed_s = 0;
    g_state.sd.timelapse_active = false;
    g_state.sd.timelapse_count = 0;
  });

  sdUnlock();
  return true;
}

// ============================================================================
// Directory Listing, Delete, Mkdir, Open for Read
// ============================================================================
String sdListDirJson(const String& path) {
  String cleanPath;
  if (!sdSanitizePath(path, cleanPath)) {
    return "{\"ok\":false,\"error\":\"Invalid path\",\"path\":\"\",\"items\":[]}";
  }

  if (!sdLock(5000)) {
    return "{\"ok\":false,\"error\":\"SD busy\",\"path\":\"" + jsonEscape(cleanPath) + "\",\"items\":[]}";
  }

  if (SD_MMC.cardType() == CARD_NONE) {
    refreshStatsLocked(false);
    sdUnlock();
    return "{\"ok\":false,\"error\":\"SD card not mounted\",\"path\":\"" + jsonEscape(cleanPath) + "\",\"items\":[]}";
  }

  File dir = SD_MMC.open(cleanPath.c_str());
  if (!dir || !dir.isDirectory()) {
    if (dir) dir.close();
    sdUnlock();
    return "{\"ok\":false,\"error\":\"Directory not found\",\"path\":\"" + jsonEscape(cleanPath) + "\",\"items\":[]}";
  }

  String json;
  json.reserve(512);
  json += "{\"ok\":true,\"path\":\"";
  json += jsonEscape(cleanPath);
  json += "\",\"items\":[";

  bool first = true;
  File entry = dir.openNextFile();
  while (entry) {
    String name = String(entry.name());
    int lastSlash = name.lastIndexOf('/');
    if (lastSlash >= 0) {
      name = name.substring(lastSlash + 1);
    }
    if (!name.isEmpty() && name != "." && name != "..") {
      String itemPath = (cleanPath == "/") ? ("/" + name) : (cleanPath + "/" + name);
      bool isDir = entry.isDirectory();
      unsigned long sz = isDir ? 0UL : (unsigned long)entry.size();
      long mtime = (long)entry.getLastWrite();
      if (mtime < 0) mtime = 0;

      if (!first) json += ",";
      first = false;

      json += "{\"name\":\"";
      json += jsonEscape(name);
      json += "\",\"path\":\"";
      json += jsonEscape(itemPath);
      json += "\",\"is_dir\":";
      json += isDir ? "true" : "false";
      json += ",\"size\":";
      json += String(sz);
      json += ",\"mtime\":";
      json += String(mtime);
      json += "}";
    }
    entry.close();
    entry = dir.openNextFile();
  }
  dir.close();
  sdUnlock();

  json += "]}";
  return json;
}

bool sdDeletePath(const String& path, String* errOut) {
  String cleanPath;
  if (!sdSanitizePath(path, cleanPath) || cleanPath == "/") {
    if (errOut) *errOut = "Invalid or protected path";
    return false;
  }

  // Prevent deleting an actively recording target
  bool conflictsActive = false;
  if (sdRecLock(1000)) {
    if (s_rec.active && s_rec.targetPath[0] != '\0') {
      String activeTarget(s_rec.targetPath);
      if (cleanPath == activeTarget || activeTarget.startsWith(cleanPath + "/")) {
        conflictsActive = true;
      }
    }
    sdRecUnlock();
  }
  if (conflictsActive) {
    if (errOut) *errOut = "Cannot delete active recording";
    return false;
  }

  if (!sdLock(10000)) {
    if (errOut) *errOut = "SD busy";
    return false;
  }

  if (SD_MMC.cardType() == CARD_NONE) {
    refreshStatsLocked(false);
    sdUnlock();
    if (errOut) *errOut = "SD card not mounted";
    return false;
  }

  if (!SD_MMC.exists(cleanPath.c_str())) {
    sdUnlock();
    if (errOut) *errOut = "Path not found";
    return false;
  }

  bool ok = deleteRecursiveLocked(cleanPath, 0);
  if (ok) {
    refreshStatsLocked(true);
  } else if (errOut) {
    *errOut = "Failed to delete path";
  }
  sdUnlock();
  return ok;
}

bool sdMkdir(const String& path, String* errOut) {
  String cleanPath;
  if (!sdSanitizePath(path, cleanPath) || cleanPath == "/") {
    if (errOut) *errOut = "Invalid directory path";
    return false;
  }

  if (!sdLock(5000)) {
    if (errOut) *errOut = "SD busy";
    return false;
  }

  if (SD_MMC.cardType() == CARD_NONE) {
    refreshStatsLocked(false);
    sdUnlock();
    if (errOut) *errOut = "SD card not mounted";
    return false;
  }

  bool ok = mkdirRecursiveLocked(cleanPath);
  if (!ok && errOut) {
    *errOut = "Failed to create directory";
  }
  sdUnlock();
  return ok;
}

File sdOpenFileForRead(const String& path) {
  String cleanPath;
  if (!sdSanitizePath(path, cleanPath) || cleanPath == "/") {
    return File();
  }
  if (SD_MMC.cardType() == CARD_NONE) {
    return File();
  }
  File f = SD_MMC.open(cleanPath.c_str(), FILE_READ);
  if (!f) {
    return File();
  }
  if (f.isDirectory()) {
    f.close();
    return File();
  }
  return f;
}

bool sdSaveJpegBuffer(const uint8_t* data, size_t len,
                      const String& folder, const String& prefix,
                      String& outPath, String* errOut) {
  if (!data || len == 0) {
    if (errOut) *errOut = "Empty JPEG buffer";
    return false;
  }

  String targetFolder = folder.isEmpty() ? String(SD_DIR_PHOTOS) : folder;
  String cleanFolder;
  if (!sdSanitizePath(targetFolder, cleanFolder)) {
    if (errOut) *errOut = "Invalid folder path";
    return false;
  }
  String safePrefix = sanitizeNamePrefix(prefix, "IMG");

  if (!sdLock(5000)) {
    if (errOut) *errOut = "SD busy";
    return false;
  }

  if (SD_MMC.cardType() == CARD_NONE) {
    refreshStatsLocked(false);
    sdUnlock();
    if (errOut) *errOut = "SD card not mounted";
    return false;
  }

  if (!mkdirRecursiveLocked(cleanFolder)) {
    sdUnlock();
    if (errOut) *errOut = "Failed to create folder";
    return false;
  }

  String path = generateUniquePathLocked(cleanFolder, safePrefix, ".jpg");
  File f = SD_MMC.open(path.c_str(), FILE_WRITE);
  if (!f) {
    sdUnlock();
    if (errOut) *errOut = "Failed to open photo file for write";
    return false;
  }

  size_t written = f.write(data, len);
  f.flush();
  f.close();

  if (written != len) {
    SD_MMC.remove(path.c_str());
    sdUnlock();
    if (errOut) *errOut = "Short write (SD full or I/O error)";
    return false;
  }

  outPath = path;
  refreshStatsLocked(true);
  sdUnlock();
  return true;
}

// ============================================================================
// Photo Capture
// ============================================================================
bool sdCapturePhoto(const String& folder, const String& prefix,
                    bool useFlash, int quality,
                    String& outPath, size_t& outSize,
                    String* errOut) {
  outPath = "";
  outSize = 0;

  if (!sdIsMounted()) {
    if (errOut) *errOut = "SD card not mounted";
    return false;
  }

  uint8_t* jpeg = nullptr;
  size_t jpegLen = 0;
  uint16_t w = 0, h = 0;
  if (!acquireJpegFrame(&jpeg, &jpegLen, &w, &h, useFlash, quality)) {
    if (errOut) *errOut = "Camera frame capture failed";
    return false;
  }

  bool ok = sdSaveJpegBuffer(jpeg, jpegLen, folder, prefix, outPath, errOut);
  free(jpeg);
  if (ok) {
    outSize = jpegLen;
  }
  return ok;
}

// ============================================================================
// Recorder Background Task (Video AVI + Timelapse Folder/AVI)
// ============================================================================
static void finalizeActiveSession() {
  RecorderMode mode = REC_IDLE;
  uint32_t startMs = 0;
  uint32_t frameCount = 0;
  int targetFps = 10;
  uint32_t intervalMs = 0;
  uint32_t maxFrames = 0;
  char donePathBuf[160] = "";

  if (sdRecLock(2000)) {
    mode = s_rec.mode;
    startMs = s_rec.startMs;
    frameCount = s_rec.frameCount;
    targetFps = s_rec.targetFps;
    intervalMs = s_rec.intervalMs;
    maxFrames = s_rec.maxFrames;
    strlcpy(donePathBuf, s_rec.targetPath, sizeof(donePathBuf));
    sdRecUnlock();
  }

  uint32_t endMs = millis();
  uint32_t elapsedMs = (endMs >= startMs) ? (endMs - startMs) : 0;
  float elapsedSec = (elapsedMs > 100) ? ((float)elapsedMs / 1000.0f) : 0.1f;

  if (sdLock(10000)) {
    if (mode == REC_VIDEO) {
      float actualFps = (frameCount > 1)
                            ? ((float)frameCount / elapsedSec)
                            : (float)targetFps;
      if (actualFps < 1.0f) actualFps = 1.0f;
      if (actualFps > 30.0f) actualFps = 30.0f;
      aviFinalizeLocked(s_rec.avi, frameCount, actualFps);
    } else if (mode == REC_TIMELAPSE_AVI) {
      float playFps = (float)kAviTimelapsePlaybackFps;
      if (frameCount > 0 && frameCount < kAviTimelapsePlaybackFps) {
        playFps = (float)frameCount;
      }
      aviFinalizeLocked(s_rec.avi, frameCount, playFps);
    }
    refreshStatsLocked(SD_MMC.cardType() != CARD_NONE);
    sdUnlock();
  }

  String donePath(donePathBuf);

  if (sdRecLock(2000)) {
    strlcpy(s_rec.lastCompletedPath, donePathBuf, sizeof(s_rec.lastCompletedPath));
    s_rec.lastCompletedFrames = frameCount;
    s_rec.mode = REC_IDLE;
    s_rec.stopRequested = false;
    s_rec.active = false;
    sdRecUnlock();
  }

  updateRecordingStateLive(false, "idle", donePath, frameCount,
                           (uint32_t)(elapsedMs / 1000UL),
                           false,
                           (mode == REC_TIMELAPSE_FOLDER || mode == REC_TIMELAPSE_AVI)
                               ? frameCount
                               : 0,
                           intervalMs, maxFrames);
}

static void sdRecorderTask(void* /*arg*/) {
  for (;;) {
    bool isActive = false;
    bool isStopReq = false;
    RecorderMode curMode = REC_IDLE;
    if (sdRecLock(500)) {
      isActive = s_rec.active;
      isStopReq = s_rec.stopRequested;
      curMode = s_rec.mode;
      sdRecUnlock();
    }

    if (!isActive || curMode == REC_IDLE) {
      vTaskDelay(pdMS_TO_TICKS(50));
      continue;
    }

    if (isStopReq) {
      finalizeActiveSession();
      continue;
    }

    uint32_t nowMs = millis();
    uint32_t elapsedSec = (nowMs >= s_rec.startMs) ? ((nowMs - s_rec.startMs) / 1000UL) : 0;

    // Check max duration limit
    if (s_rec.maxDurationSec > 0 && elapsedSec >= s_rec.maxDurationSec) {
      finalizeActiveSession();
      continue;
    }

    // Check max frames limit (timelapse)
    if ((curMode == REC_TIMELAPSE_FOLDER || curMode == REC_TIMELAPSE_AVI) &&
        s_rec.maxFrames > 0 && s_rec.frameCount >= s_rec.maxFrames) {
      finalizeActiveSession();
      continue;
    }

    // ------------------------------------------------------------------------
    // VIDEO AVI MODE
    // ------------------------------------------------------------------------
    if (curMode == REC_VIDEO) {
      uint32_t frameStartMs = millis();
      uint32_t targetPeriodMs = (s_rec.targetFps > 0) ? (1000UL / (uint32_t)s_rec.targetFps) : 100UL;

      uint8_t* jpeg = nullptr;
      size_t jpegLen = 0;
      uint16_t w = 0, h = 0;
      if (acquireJpegFrame(&jpeg, &jpegLen, &w, &h, false, s_rec.quality, &s_rec.lastFrameSeq)) {
        bool writeOk = false;
        if (sdLock(3000)) {
          bool flushNow = ((s_rec.frameCount + 1) % 25 == 0);
          writeOk = aviWriteFrameLocked(s_rec.avi, jpeg, jpegLen, w, h, flushNow);
          sdUnlock();
        }
        free(jpeg);

        if (writeOk) {
          s_rec.frameCount++;
          uint32_t elS = (millis() - s_rec.startMs) / 1000UL;
          updateRecordingStateLive(true, "video", String(s_rec.targetPath),
                                   s_rec.frameCount, elS,
                                   false, 0, s_rec.intervalMs, 0);
        } else {
          // SD write failed (full or removed) -> cleanly finalize what we have
          finalizeActiveSession();
          continue;
        }
      }

      uint32_t tookMs = millis() - frameStartMs;
      uint32_t waitMs = (tookMs < targetPeriodMs) ? (targetPeriodMs - tookMs) : 5UL;
      if (waitMs < 5UL) waitMs = 5UL;
      vTaskDelay(pdMS_TO_TICKS(waitMs));
      continue;
    }

    // ------------------------------------------------------------------------
    // TIMELAPSE MODE ("folder" OR "avi")
    // ------------------------------------------------------------------------
    if (curMode == REC_TIMELAPSE_FOLDER || curMode == REC_TIMELAPSE_AVI) {
      bool due = (s_rec.frameCount == 0) ||
                 ((nowMs - s_rec.lastCaptureMs) >= s_rec.intervalMs);

      if (!due) {
        uint32_t elS = (nowMs - s_rec.startMs) / 1000UL;
        WITH_STATE_LOCK({ g_state.sd.record_elapsed_s = elS; });
        vTaskDelay(pdMS_TO_TICKS(50));
        continue;
      }

      s_rec.lastCaptureMs = nowMs;
      uint8_t* jpeg = nullptr;
      size_t jpegLen = 0;
      uint16_t w = 0, h = 0;
      if (acquireJpegFrame(&jpeg, &jpegLen, &w, &h, s_rec.useFlash, s_rec.quality)) {
        bool writeOk = false;
        if (sdLock(5000)) {
          if (curMode == REC_TIMELAPSE_AVI) {
            // Flush every frame in AVI timelapse to protect long sessions
            writeOk = aviWriteFrameLocked(s_rec.avi, jpeg, jpegLen, w, h, true);
          } else {
            char framePath[192];
            snprintf(framePath, sizeof(framePath), "%s/frame_%05lu.jpg",
                     s_rec.targetPath,
                     (unsigned long)(s_rec.frameCount + 1));
            File f = SD_MMC.open(framePath, FILE_WRITE);
            if (f) {
              size_t wr = f.write(jpeg, jpegLen);
              f.flush();
              f.close();
              writeOk = (wr == jpegLen);
              if (!writeOk) {
                SD_MMC.remove(framePath);
              }
            }
          }
          sdUnlock();
        }
        free(jpeg);

        if (writeOk) {
          s_rec.frameCount++;
          uint32_t elS = (millis() - s_rec.startMs) / 1000UL;
          updateRecordingStateLive(true, "timelapse", String(s_rec.targetPath),
                                   s_rec.frameCount, elS,
                                   true, s_rec.frameCount,
                                   s_rec.intervalMs, s_rec.maxFrames);
        } else {
          finalizeActiveSession();
          continue;
        }
      }

      // Immediately stop if maxFrames reached
      if (s_rec.maxFrames > 0 && s_rec.frameCount >= s_rec.maxFrames) {
        finalizeActiveSession();
      }
      vTaskDelay(pdMS_TO_TICKS(20));
    }
  }
}

bool sdStartTask() {
  if (s_recorderTaskHandle != nullptr) {
    return true;
  }
  BaseType_t ok = xTaskCreatePinnedToCore(
      sdRecorderTask,
      "sdRecorderTask",
      RECORDER_TASK_STACK_SIZE,
      nullptr,
      2,
      &s_recorderTaskHandle,
      RECORDER_TASK_CORE);
  return ok == pdPASS;
}

// ============================================================================
// Video Recording API
// ============================================================================
bool sdStartVideo(int fps, uint32_t maxDurationSec, int quality,
                  const String& prefix, String* outPath, String* errOut) {
  if (!sdRecLock(2000)) {
    if (errOut) *errOut = "Recorder state busy";
    return false;
  }
  if (s_rec.active || s_rec.starting) {
    sdRecUnlock();
    if (errOut) *errOut = "A recording or timelapse is already active";
    return false;
  }
  s_rec.starting = true;
  sdRecUnlock();

  auto clearStarting = []() {
    if (sdRecLock(2000)) {
      s_rec.starting = false;
      sdRecUnlock();
    }
  };

  if (!sdIsMounted()) {
    clearStarting();
    if (errOut) *errOut = "SD card not mounted";
    return false;
  }
  if (!sdStartTask()) {
    clearStarting();
    if (errOut) *errOut = "Failed to start SD recorder task";
    return false;
  }

  if (fps < 1) fps = 1;
  if (fps > 30) fps = 30;
  String safePrefix = sanitizeNamePrefix(prefix, "VID");

  uint16_t camW = 800, camH = 600;
  WITH_STATE_LOCK({
    camW = g_state.camera.width;
    camH = g_state.camera.height;
  });

  if (!sdLock(5000)) {
    clearStarting();
    if (errOut) *errOut = "SD busy";
    return false;
  }
  if (SD_MMC.cardType() == CARD_NONE) {
    refreshStatsLocked(false);
    sdUnlock();
    clearStarting();
    if (errOut) *errOut = "SD card not mounted";
    return false;
  }

  if (!mkdirRecursiveLocked(SD_DIR_VIDEOS)) {
    sdUnlock();
    clearStarting();
    if (errOut) *errOut = "Failed to create /videos directory";
    return false;
  }

  String path = generateUniquePathLocked(SD_DIR_VIDEOS, safePrefix, ".avi");
  if (!aviOpenLocked(s_rec.avi, path, camW, camH, (float)fps)) {
    sdUnlock();
    clearStarting();
    if (errOut) *errOut = "Failed to create AVI file on SD";
    return false;
  }
  sdUnlock();

  if (sdRecLock(2000)) {
    s_rec.targetFps = fps;
    s_rec.maxDurationSec = maxDurationSec;
    s_rec.quality = quality;
    s_rec.useFlash = false;
    s_rec.maxFrames = 0;
    s_rec.intervalMs = 0;
    strlcpy(s_rec.targetPath, path.c_str(), sizeof(s_rec.targetPath));
    s_rec.startMs = millis();
    s_rec.lastCaptureMs = 0;
    s_rec.frameCount = 0;
    s_rec.lastFrameSeq = 0;
    s_rec.stopRequested = false;
    s_rec.mode = REC_VIDEO;
    s_rec.active = true;
    s_rec.starting = false;
    sdRecUnlock();
  }

  updateRecordingStateLive(true, "video", path, 0, 0, false, 0, 0, 0);
  if (outPath) *outPath = path;
  return true;
}

bool sdStopVideo(String* outPath, uint32_t* outFrames) {
  bool shouldStop = false;
  if (sdRecLock(2000)) {
    if (s_rec.active && s_rec.mode == REC_VIDEO) {
      s_rec.stopRequested = true;
      shouldStop = true;
    } else {
      if (outPath) *outPath = String(s_rec.lastCompletedPath);
      if (outFrames) *outFrames = s_rec.lastCompletedFrames;
    }
    sdRecUnlock();
  }
  if (!shouldStop) {
    return false;
  }

  uint32_t waitStart = millis();
  bool stillActive = true;
  while ((millis() - waitStart) < 8000UL) {
    if (sdRecLock(500)) {
      stillActive = s_rec.active;
      sdRecUnlock();
    }
    if (!stillActive) break;
    vTaskDelay(pdMS_TO_TICKS(20));
  }

  if (sdRecLock(2000)) {
    stillActive = s_rec.active;
    if (outPath) *outPath = String(s_rec.lastCompletedPath);
    if (outFrames) *outFrames = s_rec.lastCompletedFrames;
    sdRecUnlock();
  }
  return !stillActive;
}

// ============================================================================
// Timelapse Engine API ("folder" or "avi")
// ============================================================================
bool sdStartTimelapse(uint32_t intervalMs, uint32_t maxFrames,
                      uint32_t durationSec, int quality,
                      const String& mode, const String& prefix,
                      bool useFlash, String* outTarget, String* errOut) {
  if (!sdRecLock(2000)) {
    if (errOut) *errOut = "Recorder state busy";
    return false;
  }
  if (s_rec.active || s_rec.starting) {
    sdRecUnlock();
    if (errOut) *errOut = "A recording or timelapse is already active";
    return false;
  }
  s_rec.starting = true;
  sdRecUnlock();

  auto clearStarting = []() {
    if (sdRecLock(2000)) {
      s_rec.starting = false;
      sdRecUnlock();
    }
  };

  if (!sdIsMounted()) {
    clearStarting();
    if (errOut) *errOut = "SD card not mounted";
    return false;
  }
  if (!sdStartTask()) {
    clearStarting();
    if (errOut) *errOut = "Failed to start SD recorder task";
    return false;
  }

  if (intervalMs < 500) intervalMs = 500;
  String safePrefix = sanitizeNamePrefix(prefix, "TL");
  String modeLower = mode;
  modeLower.toLowerCase();
  bool isAvi = (modeLower == "avi");

  uint16_t camW = 800, camH = 600;
  WITH_STATE_LOCK({
    camW = g_state.camera.width;
    camH = g_state.camera.height;
  });

  if (!sdLock(5000)) {
    clearStarting();
    if (errOut) *errOut = "SD busy";
    return false;
  }
  if (SD_MMC.cardType() == CARD_NONE) {
    refreshStatsLocked(false);
    sdUnlock();
    clearStarting();
    if (errOut) *errOut = "SD card not mounted";
    return false;
  }

  if (!mkdirRecursiveLocked(SD_DIR_TIMELAPSES)) {
    sdUnlock();
    clearStarting();
    if (errOut) *errOut = "Failed to create /timelapses directory";
    return false;
  }

  String target;
  if (isAvi) {
    target = generateUniquePathLocked(SD_DIR_TIMELAPSES, safePrefix, ".avi");
    if (!aviOpenLocked(s_rec.avi, target, camW, camH, (float)kAviTimelapsePlaybackFps)) {
      sdUnlock();
      clearStarting();
      if (errOut) *errOut = "Failed to create timelapse AVI on SD";
      return false;
    }
  } else {
    target = generateUniquePathLocked(SD_DIR_TIMELAPSES, safePrefix, "");
    if (!mkdirRecursiveLocked(target)) {
      sdUnlock();
      clearStarting();
      if (errOut) *errOut = "Failed to create timelapse folder on SD";
      return false;
    }
  }
  sdUnlock();

  if (sdRecLock(2000)) {
    s_rec.intervalMs = intervalMs;
    s_rec.maxFrames = maxFrames;
    s_rec.maxDurationSec = durationSec;
    s_rec.quality = quality;
    s_rec.useFlash = useFlash;
    s_rec.targetFps = (int)kAviTimelapsePlaybackFps;
    strlcpy(s_rec.targetPath, target.c_str(), sizeof(s_rec.targetPath));
    s_rec.startMs = millis();
    s_rec.lastCaptureMs = 0;
    s_rec.frameCount = 0;
    s_rec.lastFrameSeq = 0;
    s_rec.stopRequested = false;
    s_rec.mode = isAvi ? REC_TIMELAPSE_AVI : REC_TIMELAPSE_FOLDER;
    s_rec.active = true;
    s_rec.starting = false;
    sdRecUnlock();
  }

  updateRecordingStateLive(true, "timelapse", target, 0, 0,
                           true, 0, intervalMs, maxFrames);
  if (outTarget) *outTarget = target;
  return true;
}

bool sdStopTimelapse(String* outTarget, uint32_t* outCount) {
  bool shouldStop = false;
  if (sdRecLock(2000)) {
    if (s_rec.active &&
        (s_rec.mode == REC_TIMELAPSE_FOLDER || s_rec.mode == REC_TIMELAPSE_AVI)) {
      s_rec.stopRequested = true;
      shouldStop = true;
    } else {
      if (outTarget) *outTarget = String(s_rec.lastCompletedPath);
      if (outCount) *outCount = s_rec.lastCompletedFrames;
    }
    sdRecUnlock();
  }
  if (!shouldStop) {
    return false;
  }

  uint32_t waitStart = millis();
  bool stillActive = true;
  while ((millis() - waitStart) < 8000UL) {
    if (sdRecLock(500)) {
      stillActive = s_rec.active;
      sdRecUnlock();
    }
    if (!stillActive) break;
    vTaskDelay(pdMS_TO_TICKS(20));
  }

  if (sdRecLock(2000)) {
    stillActive = s_rec.active;
    if (outTarget) *outTarget = String(s_rec.lastCompletedPath);
    if (outCount) *outCount = s_rec.lastCompletedFrames;
    sdRecUnlock();
  }
  return !stillActive;
}

#include "web_server.h"

#include <ctype.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include <atomic>

#include "app_state.h"
#include "audio_hw508.h"
#include "camera_manager.h"
#include "config.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "lwip/sockets.h"
#include "rescue_ui.h"
#include "sd_manager.h"
#include "studio_assets.h"
#include "wifi_manager.h"

namespace {

static const char* TAG = "web_server";

static constexpr size_t MAX_JSON_BODY_BYTES = 4096;
static constexpr size_t MAX_PCM_HTTP_BYTES = 32768;
static constexpr size_t PCM_HTTP_CHUNK_BYTES = 4096;
static constexpr size_t SD_DOWNLOAD_CHUNK_BYTES = 8192;
static constexpr size_t WS_STATIC_BUF_BYTES = 4096;
static constexpr size_t WS_MAX_FRAME_BYTES = 16384;
static constexpr size_t STREAM_WORKER_STACK_BYTES = 6144;

static httpd_handle_t s_apiServer = nullptr;
static httpd_handle_t s_streamServer = nullptr;
static std::atomic<bool> s_running{false};
static std::atomic<uint32_t> s_activeStreams{0};
static uint8_t s_wsStaticRxBuf[WS_STATIC_BUF_BYTES];

// ============================================================================
// Pure String / URL / JSON Helpers (Zero External Libraries)
// ============================================================================

static int hexVal(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
  if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
  return -1;
}

static String urlDecode(const String& in) {
  String out;
  out.reserve(in.length());
  const size_t n = in.length();
  for (size_t i = 0; i < n; ++i) {
    char c = in[i];
    if (c == '+') {
      out += ' ';
    } else if (c == '%' && i + 2 < n) {
      int hi = hexVal(in[i + 1]);
      int lo = hexVal(in[i + 2]);
      if (hi >= 0 && lo >= 0) {
        out += static_cast<char>((hi << 4) | lo);
        i += 2;
      } else {
        out += c;
      }
    } else {
      out += c;
    }
  }
  return out;
}

static String jsonEscapeStr(const char* src) {
  if (src == nullptr) return String();
  String out;
  size_t len = strlen(src);
  out.reserve(len + 8);
  for (size_t i = 0; i < len; ++i) {
    unsigned char c = static_cast<unsigned char>(src[i]);
    switch (c) {
      case '"':  out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b";  break;
      case '\f': out += "\\f";  break;
      case '\n': out += "\\n";  break;
      case '\r': out += "\\r";  break;
      case '\t': out += "\\t";  break;
      default:
        if (c < 0x20) {
          char esc[8];
          snprintf(esc, sizeof(esc), "\\u%04x", static_cast<unsigned>(c));
          out += esc;
        } else {
          out += static_cast<char>(c);
        }
        break;
    }
  }
  return out;
}

static String jsonEscapeStr(const String& s) {
  return jsonEscapeStr(s.c_str());
}

static void skipJsonWs(const char* s, size_t len, size_t& pos) {
  while (pos < len) {
    char c = s[pos];
    if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
      ++pos;
    } else {
      break;
    }
  }
}

static bool parseJsonStringToken(const char* s, size_t len, size_t& pos, String& out) {
  if (pos >= len || s[pos] != '"') return false;
  ++pos;
  out = "";
  while (pos < len) {
    char c = s[pos++];
    if (c == '"') {
      return true;
    }
    if (c == '\\') {
      if (pos >= len) return false;
      char e = s[pos++];
      switch (e) {
        case '"':  out += '"';  break;
        case '\\': out += '\\'; break;
        case '/':  out += '/';  break;
        case 'b':  out += '\b'; break;
        case 'f':  out += '\f'; break;
        case 'n':  out += '\n'; break;
        case 'r':  out += '\r'; break;
        case 't':  out += '\t'; break;
        case 'u':
          if (pos + 4 <= len) {
            int h0 = hexVal(s[pos]);
            int h1 = hexVal(s[pos + 1]);
            int h2 = hexVal(s[pos + 2]);
            int h3 = hexVal(s[pos + 3]);
            if (h0 >= 0 && h1 >= 0 && h2 >= 0 && h3 >= 0) {
              uint16_t cp = static_cast<uint16_t>((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
              if (cp > 0 && cp < 0x80) {
                out += static_cast<char>(cp);
              }
              pos += 4;
            }
          }
          break;
        default:
          out += e;
          break;
      }
    } else {
      out += c;
    }
  }
  return false;
}

static void skipJsonValue(const char* s, size_t len, size_t& pos) {
  skipJsonWs(s, len, pos);
  if (pos >= len) return;
  char c = s[pos];
  if (c == '"') {
    String dummy;
    parseJsonStringToken(s, len, pos, dummy);
    return;
  }
  if (c == '{' || c == '[') {
    char openCh = c;
    char closeCh = (c == '{') ? '}' : ']';
    int depth = 0;
    bool inStr = false;
    while (pos < len) {
      char ch = s[pos++];
      if (inStr) {
        if (ch == '\\' && pos < len) {
          ++pos;
        } else if (ch == '"') {
          inStr = false;
        }
      } else {
        if (ch == '"') {
          inStr = true;
        } else if (ch == openCh) {
          ++depth;
        } else if (ch == closeCh) {
          --depth;
          if (depth == 0) return;
        }
      }
    }
    return;
  }
  while (pos < len) {
    char ch = s[pos];
    if (ch == ',' || ch == '}' || ch == ']' || ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') {
      break;
    }
    ++pos;
  }
}

// Finds a top-level key in a JSON object and positions valPos at the start of its value.
static bool jsonFindValueStart(const String& json, const char* targetKey, size_t& valPos) {
  const char* s = json.c_str();
  const size_t len = json.length();
  size_t pos = 0;
  skipJsonWs(s, len, pos);
  if (pos >= len || s[pos] != '{') return false;
  ++pos;

  while (pos < len) {
    skipJsonWs(s, len, pos);
    if (pos >= len || s[pos] == '}') return false;
    if (s[pos] == ',') {
      ++pos;
      continue;
    }
    String key;
    if (!parseJsonStringToken(s, len, pos, key)) return false;
    skipJsonWs(s, len, pos);
    if (pos >= len || s[pos] != ':') return false;
    ++pos;
    skipJsonWs(s, len, pos);
    if (key.equals(targetKey)) {
      valPos = pos;
      return true;
    }
    skipJsonValue(s, len, pos);
  }
  return false;
}

static bool jsonGetString(const String& json, const char* key, String& out) {
  size_t pos = 0;
  if (!jsonFindValueStart(json, key, pos)) return false;
  const char* s = json.c_str();
  const size_t len = json.length();
  if (pos >= len || s[pos] != '"') return false;
  return parseJsonStringToken(s, len, pos, out);
}

static bool jsonGetInt(const String& json, const char* key, int& out) {
  size_t pos = 0;
  if (!jsonFindValueStart(json, key, pos)) return false;
  const char* s = json.c_str();
  const size_t len = json.length();
  if (pos >= len) return false;

  if (s[pos] == '"') {
    String strVal;
    if (!parseJsonStringToken(s, len, pos, strVal) || strVal.length() == 0) return false;
    char* endPtr = nullptr;
    long v = strtol(strVal.c_str(), &endPtr, 10);
    if (endPtr == strVal.c_str()) return false;
    out = static_cast<int>(v);
    return true;
  }

  if (s[pos] == '-' || s[pos] == '+' || (s[pos] >= '0' && s[pos] <= '9')) {
    char* endPtr = nullptr;
    double v = strtod(s + pos, &endPtr);
    if (endPtr == s + pos || !isfinite(v)) return false;
    out = static_cast<int>(lround(v));
    return true;
  }

  if (strncmp(s + pos, "true", 4) == 0) {
    out = 1;
    return true;
  }
  if (strncmp(s + pos, "false", 5) == 0) {
    out = 0;
    return true;
  }
  return false;
}

static bool jsonGetUInt32(const String& json, const char* key, uint32_t& out) {
  size_t pos = 0;
  if (!jsonFindValueStart(json, key, pos)) return false;
  const char* s = json.c_str();
  const size_t len = json.length();
  if (pos >= len) return false;

  if (s[pos] == '"') {
    String strVal;
    if (!parseJsonStringToken(s, len, pos, strVal) || strVal.length() == 0) return false;
    char* endPtr = nullptr;
    unsigned long v = strtoul(strVal.c_str(), &endPtr, 10);
    if (endPtr == strVal.c_str()) return false;
    out = static_cast<uint32_t>(v);
    return true;
  }

  if (s[pos] >= '0' && s[pos] <= '9') {
    char* endPtr = nullptr;
    double v = strtod(s + pos, &endPtr);
    if (endPtr == s + pos || !isfinite(v) || v < 0.0) return false;
    out = static_cast<uint32_t>(llround(v));
    return true;
  }
  return false;
}

static bool jsonGetBool(const String& json, const char* key, bool& out) {
  size_t pos = 0;
  if (!jsonFindValueStart(json, key, pos)) return false;
  const char* s = json.c_str();
  const size_t len = json.length();
  if (pos >= len) return false;

  if (strncmp(s + pos, "true", 4) == 0) {
    out = true;
    return true;
  }
  if (strncmp(s + pos, "false", 5) == 0) {
    out = false;
    return true;
  }
  if (s[pos] == '"') {
    String strVal;
    if (!parseJsonStringToken(s, len, pos, strVal)) return false;
    strVal.trim();
    strVal.toLowerCase();
    if (strVal == "true" || strVal == "1" || strVal == "yes" || strVal == "on") {
      out = true;
      return true;
    }
    if (strVal == "false" || strVal == "0" || strVal == "no" || strVal == "off") {
      out = false;
      return true;
    }
    return false;
  }
  if (s[pos] == '-' || (s[pos] >= '0' && s[pos] <= '9')) {
    char* endPtr = nullptr;
    long v = strtol(s + pos, &endPtr, 10);
    if (endPtr == s + pos) return false;
    out = (v != 0);
    return true;
  }
  return false;
}

static bool getQueryParam(httpd_req_t* req, const char* key, String& out) {
  out = "";
  if (req == nullptr || key == nullptr || key[0] == '\0') return false;

  size_t qlen = httpd_req_get_url_query_len(req);
  if (qlen == 0 || qlen > 1024) return false;

  char* qbuf = static_cast<char*>(malloc(qlen + 1));
  if (qbuf == nullptr) return false;

  bool found = false;
  if (httpd_req_get_url_query_str(req, qbuf, qlen + 1) == ESP_OK) {
    const size_t keyLen = strlen(key);
    const char* p = qbuf;
    while (*p != '\0') {
      const char* amp = strchr(p, '&');
      const char* segEnd = (amp != nullptr) ? amp : (p + strlen(p));
      const char* eq = static_cast<const char*>(memchr(p, '=', static_cast<size_t>(segEnd - p)));

      size_t klen = (eq != nullptr) ? static_cast<size_t>(eq - p) : static_cast<size_t>(segEnd - p);
      if (klen == keyLen && memcmp(p, key, keyLen) == 0) {
        if (eq != nullptr) {
          String rawVal;
          rawVal.reserve(static_cast<size_t>(segEnd - (eq + 1)));
          for (const char* v = eq + 1; v < segEnd; ++v) {
            rawVal += *v;
          }
          out = urlDecode(rawVal);
        } else {
          out = "";
        }
        found = true;
        break;
      }
      if (amp == nullptr) break;
      p = amp + 1;
    }
  }

  free(qbuf);
  return found;
}

static bool getHeaderStr(httpd_req_t* req, const char* name, String& out) {
  out = "";
  if (req == nullptr || name == nullptr) return false;
  size_t len = httpd_req_get_hdr_value_len(req, name);
  if (len == 0 || len > 512) return false;

  char* buf = static_cast<char*>(malloc(len + 1));
  if (buf == nullptr) return false;

  bool ok = (httpd_req_get_hdr_value_str(req, name, buf, len + 1) == ESP_OK);
  if (ok) {
    out = String(buf);
  }
  free(buf);
  return ok;
}

static bool readRequestBody(httpd_req_t* req, String& out, size_t maxBytes = MAX_JSON_BODY_BYTES) {
  out = "";
  if (req == nullptr) return false;
  if (req->content_len == 0) return true;
  if (req->content_len > maxBytes) return false;

  char* buf = static_cast<char*>(malloc(req->content_len + 1));
  if (buf == nullptr) return false;

  size_t remaining = req->content_len;
  size_t offset = 0;
  int timeouts = 0;

  while (remaining > 0) {
    int r = httpd_req_recv(req, buf + offset, remaining);
    if (r > 0) {
      offset += static_cast<size_t>(r);
      remaining -= static_cast<size_t>(r);
      timeouts = 0;
    } else if (r == HTTPD_SOCK_ERR_TIMEOUT) {
      if (++timeouts > 3) {
        free(buf);
        return false;
      }
      continue;
    } else {
      free(buf);
      return false;
    }
  }

  buf[offset] = '\0';
  out = String(buf);
  free(buf);
  return true;
}

// ============================================================================
// Common HTTP Response & CORS Helpers
// ============================================================================

static void addCorsHeaders(httpd_req_t* req) {
  httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", CORS_ALLOW_ORIGIN);
  httpd_resp_set_hdr(req, "Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
  httpd_resp_set_hdr(req, "Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
  httpd_resp_set_hdr(req, "Access-Control-Allow-Private-Network", CORS_ALLOW_PRIVATE_NETWORK);
}

static esp_err_t sendJsonResponse(httpd_req_t* req,
                                  const char* status,
                                  const String& json) {
  addCorsHeaders(req);
  httpd_resp_set_status(req, status);
  httpd_resp_set_type(req, "application/json; charset=utf-8");
  httpd_resp_set_hdr(req, "Cache-Control", "no-store");
  return httpd_resp_send(req, json.c_str(), json.length());
}

static esp_err_t sendJsonError(httpd_req_t* req, const char* status, const String& msg) {
  String body = "{\"ok\":false,\"error\":\"";
  body += jsonEscapeStr(msg);
  body += "\"}";
  return sendJsonResponse(req, status, body);
}

static String buildAudioStateJson(const AudioState& a, int liveBufferPct) {
  char buf[320];
  snprintf(buf, sizeof(buf),
           "{\"backend\":\"%s\",\"pin\":%d,\"diff_pin\":%d,\"differential\":%s,\"mode\":\"%s\","
           "\"volume\":%u,\"boost\":%s,\"sample_rate\":%u,\"buffer_pct\":%d,\"freq_hz\":%lu,"
           "\"i2s_pins\":{\"mclk\":%d,\"bclk\":%d,\"dout\":%d,\"ws\":%d}}",
           a.backend,
           static_cast<int>(a.pin),
           static_cast<int>(a.diff_pin),
           a.differential ? "true" : "false",
           a.mode,
           static_cast<unsigned>(a.volume),
           (a.boost != 0) ? "true" : "false",
           static_cast<unsigned>(a.sample_rate),
           liveBufferPct,
           static_cast<unsigned long>(a.freq_hz),
           AUDIO_I2S_MCLK_PIN,
           AUDIO_I2S_BCLK_PIN,
           AUDIO_I2S_DOUT_PIN,
           AUDIO_I2S_WS_PIN);
  return String(buf);
}

static String extractBasename(const String& path) {
  int slash = path.lastIndexOf('/');
  String name = (slash >= 0) ? path.substring(slash + 1) : path;
  name.trim();
  if (name.length() == 0) name = "download.bin";

  String safe;
  safe.reserve(name.length());
  for (size_t i = 0; i < name.length(); ++i) {
    char c = name[i];
    if (c == '"' || c == '\\' || c == '/' || c == '\r' || c == '\n') {
      safe += '_';
    } else if (static_cast<unsigned char>(c) >= 0x20 && static_cast<unsigned char>(c) < 0x7f) {
      safe += c;
    } else {
      safe += '_';
    }
  }
  return safe.length() > 0 ? safe : String("download.bin");
}

static bool verifyPairToken(httpd_req_t* req, const String& bodyJson) {
  String bodyToken;
  String hdrToken;
  bool hasBodyToken = jsonGetString(bodyJson, "token", bodyToken);
  bool hasHdrToken = getHeaderStr(req, "X-Pair-Token", hdrToken);

  if (hasBodyToken) {
    bodyToken.trim();
    if (!bodyToken.equals(PAIR_TOKEN)) return false;
  }
  if (hasHdrToken) {
    hdrToken.trim();
    if (!hdrToken.equals(PAIR_TOKEN)) return false;
  }
  return hasBodyToken || hasHdrToken;
}

static void rebootTask(void* /*arg*/) {
  // Primary clean shutdown is performed by main.cpp's loop() when
  // g_state.system.reboot_requested is set; this task acts as a safety fallback.
  vTaskDelay(pdMS_TO_TICKS(2500));
  audioStop();
  sdStopVideo();
  sdStopTimelapse();
  vTaskDelay(pdMS_TO_TICKS(150));
  ESP.restart();
  vTaskDelete(nullptr);
}

// ============================================================================
// Port 80 Handlers: CORS Preflight & Rescue UI
// ============================================================================

static esp_err_t handleOptions(httpd_req_t* req) {
  addCorsHeaders(req);
  httpd_resp_set_hdr(req, "Access-Control-Max-Age", "86400");
  httpd_resp_set_status(req, HTTPD_204);
  return httpd_resp_send(req, nullptr, 0);
}

static esp_err_t handleRescue(httpd_req_t* req) {
  addCorsHeaders(req);
  httpd_resp_set_type(req, "text/html; charset=utf-8");
  httpd_resp_set_hdr(req, "Cache-Control", "no-store");
  return httpd_resp_send(req, RESCUE_UI_HTML, sizeof(RESCUE_UI_HTML) - 1);
}

static esp_err_t handleStudioAsset(httpd_req_t* req) {
  addCorsHeaders(req);

  String uri(req->uri);
  int qpos = uri.indexOf('?');
  if (qpos >= 0) {
    uri = uri.substring(0, qpos);
  }

  for (size_t i = 0; i < STUDIO_ASSETS_COUNT; ++i) {
    if (uri.equals(STUDIO_ASSETS[i].uri)) {
      httpd_resp_set_type(req, STUDIO_ASSETS[i].content_type);
      httpd_resp_set_hdr(req, "Content-Encoding", "gzip");
      httpd_resp_set_hdr(req, "Cache-Control",
                         (uri == "/" || uri == "/index.html") ? "no-store" : "public, max-age=300");
      return httpd_resp_send(
          req,
          reinterpret_cast<const char*>(STUDIO_ASSETS[i].data),
          static_cast<ssize_t>(STUDIO_ASSETS[i].len));
    }
  }

  httpd_resp_set_status(req, HTTPD_404);
  httpd_resp_set_type(req, "text/plain");
  return httpd_resp_sendstr(req, "Asset not found");
}

// ============================================================================
// Port 80 Handlers: Identity, Pairing, System Status & Reboot
// ============================================================================

static esp_err_t handleIdentity(httpd_req_t* req) {
  AppState snap;
  WITH_STATE_LOCK({ snap = g_state; });

  String json;
  json.reserve(512);
  json += "{\"ok\":true,\"device_id\":\"";
  json += jsonEscapeStr(snap.device_id);
  json += "\",\"mac\":\"";
  json += jsonEscapeStr(snap.mac);
  json += "\",\"token_hint\":\"";
  json += jsonEscapeStr(PAIR_TOKEN_HINT);
  json += "\",\"firmware\":\"";
  json += jsonEscapeStr(FW_VERSION);
  json += "\",\"ip\":\"";
  json += jsonEscapeStr(snap.wifi.ip);
  json += "\",\"hostname\":\"";
  json += jsonEscapeStr(snap.wifi.hostname);
  json += "\",\"ssid\":\"";
  json += jsonEscapeStr(snap.wifi.ssid);
  json += "\",\"rssi\":";
  json += String(static_cast<int>(snap.wifi.rssi));
  json += ",\"bssid\":\"";
  json += jsonEscapeStr(snap.wifi.bssid);
  json += "\",\"stream_port\":";
  json += String(HTTP_STREAM_PORT);
  json += ",\"audio_ws_path\":\"";
  json += jsonEscapeStr(AUDIO_WS_PATH);
  json += "\",\"paired\":";
  json += snap.wifi.paired ? "true" : "false";
  json += ",\"rescue_ap\":";
  json += snap.wifi.rescue_ap ? "true" : "false";
  json += "}";

  return sendJsonResponse(req, HTTPD_200, json);
}

static esp_err_t handlePairBind(httpd_req_t* req) {
  String body;
  if (!readRequestBody(req, body)) {
    return sendJsonError(req, HTTPD_400, "Failed to read request body");
  }

  if (!verifyPairToken(req, body)) {
    return sendJsonError(req, "403 Forbidden", "Invalid pair token");
  }

  String bridgeHost;
  jsonGetString(body, "bridge_host", bridgeHost);
  bridgeHost.trim();

  int bridgePort = 8787;
  if (!jsonGetInt(body, "bridge_port", bridgePort) || bridgePort < 1 || bridgePort > 65535) {
    bridgePort = 8787;
  }

  if (bridgeHost.length() == 0) {
    bridgeHost = wifiGetBridgeHost();
  }
  if (bridgeHost.length() > 0) {
    if (!wifiSaveBridgeHost(bridgeHost, static_cast<uint16_t>(bridgePort))) {
      return sendJsonError(req, HTTPD_500, "Failed to persist pairing state");
    }
  }

  AppState snap;
  WITH_STATE_LOCK({ snap = g_state; });

  String json;
  json.reserve(256);
  json += "{\"ok\":true,\"paired\":true,\"device_id\":\"";
  json += jsonEscapeStr(snap.device_id);
  json += "\",\"mac\":\"";
  json += jsonEscapeStr(snap.mac);
  json += "\",\"bridge_host\":\"";
  json += jsonEscapeStr(bridgeHost);
  json += "\",\"bridge_port\":";
  json += String(bridgePort);
  json += "}";

  return sendJsonResponse(req, HTTPD_200, json);
}

static esp_err_t handleStatus(httpd_req_t* req) {
  const uint64_t uptimeMs = static_cast<uint64_t>(esp_timer_get_time() / 1000ULL);
  const uint32_t freeHeap = ESP.getFreeHeap();
  const uint32_t minFreeHeap = ESP.getMinFreeHeap();
  const uint32_t freePsram = psramFound() ? ESP.getFreePsram() : 0U;
  const uint32_t totalPsram = psramFound() ? ESP.getPsramSize() : 0U;
  const uint32_t cpuMhz = ESP.getCpuFreqMHz();

  const int liveAudioBufPct = audioGetBufferPct();

  AppState snap;
  WITH_STATE_LOCK({
    g_state.system.uptime_ms = uptimeMs;
    g_state.system.free_heap = freeHeap;
    g_state.system.min_free_heap = minFreeHeap;
    g_state.system.free_psram = freePsram;
    g_state.system.total_psram = totalPsram;
    g_state.system.cpu_mhz = cpuMhz;
    g_state.audio.buffer_pct = static_cast<uint8_t>(
        liveAudioBufPct < 0 ? 0 : (liveAudioBufPct > 100 ? 100 : liveAudioBufPct));
    snap = g_state;
  });

  float tempC = snap.system.temp_c;
  if (!isfinite(tempC)) tempC = 0.0f;

  const String camJson = cameraGetStatusJson();
  const String sdJson = sdStatusJson();
  const String audioJson = buildAudioStateJson(snap.audio, liveAudioBufPct);

  char tempStr[16];
  snprintf(tempStr, sizeof(tempStr), "%.1f", static_cast<double>(tempC));

  String json;
  json.reserve(1600);
  json += "{\"ok\":true,\"device_id\":\"";
  json += jsonEscapeStr(snap.device_id);
  json += "\",\"mac\":\"";
  json += jsonEscapeStr(snap.mac);
  json += "\",\"uptime_ms\":";
  json += String(static_cast<unsigned long long>(snap.system.uptime_ms));

  json += ",\"wifi\":{\"connected\":";
  json += snap.wifi.connected ? "true" : "false";
  json += ",\"ssid\":\"";
  json += jsonEscapeStr(snap.wifi.ssid);
  json += "\",\"ip\":\"";
  json += jsonEscapeStr(snap.wifi.ip);
  json += "\",\"rssi\":";
  json += String(static_cast<int>(snap.wifi.rssi));
  json += ",\"bssid\":\"";
  json += jsonEscapeStr(snap.wifi.bssid);
  json += "\",\"channel\":";
  json += String(static_cast<unsigned>(snap.wifi.channel));
  json += ",\"reconnects\":";
  json += String(snap.wifi.reconnects);
  json += ",\"rescue_ap\":";
  json += snap.wifi.rescue_ap ? "true" : "false";
  json += ",\"paired\":";
  json += snap.wifi.paired ? "true" : "false";
  json += ",\"bridge_host\":\"";
  json += jsonEscapeStr(snap.wifi.bridge_host);
  json += "\",\"bridge_port\":";
  json += String(snap.wifi.bridge_port);
  json += "}";

  json += ",\"system\":{\"free_heap\":";
  json += String(snap.system.free_heap);
  json += ",\"min_free_heap\":";
  json += String(snap.system.min_free_heap);
  json += ",\"free_psram\":";
  json += String(snap.system.free_psram);
  json += ",\"total_psram\":";
  json += String(snap.system.total_psram);
  json += ",\"cpu_mhz\":";
  json += String(snap.system.cpu_mhz);
  json += ",\"temp_c\":";
  json += tempStr;
  json += ",\"status_led_mode\":\"";
  json += jsonEscapeStr(snap.system.status_led_mode);
  json += "\",\"status_led_on\":";
  json += snap.system.status_led_on ? "true" : "false";
  json += "}";

  json += ",\"camera\":";
  json += camJson;
  json += ",\"sd\":";
  json += sdJson;
  json += ",\"audio\":";
  json += audioJson;
  json += "}";

  return sendJsonResponse(req, HTTPD_200, json);
}

static esp_err_t handleSystemReboot(httpd_req_t* req) {
  WITH_STATE_LOCK({ g_state.system.reboot_requested = true; });
  esp_err_t err = sendJsonResponse(req, HTTPD_200, "{\"ok\":true,\"rebooting\":true}");
  xTaskCreatePinnedToCore(rebootTask, "sys_reboot", 3072, nullptr, 5, nullptr, 0);
  return err;
}

// ============================================================================
// Port 80 Handlers: Camera Control & Snapshot
// ============================================================================

static esp_err_t handleCameraResolutions(httpd_req_t* req) {
  return sendJsonResponse(req, HTTPD_200, cameraGetResolutionsJson());
}

static esp_err_t handleCameraConfig(httpd_req_t* req) {
  String body;
  if (!readRequestBody(req, body)) {
    return sendJsonError(req, HTTPD_400, "Failed to read camera config body");
  }
  if (!cameraIsReady()) {
    return sendJsonError(req, "503 Service Unavailable", "Camera not ready");
  }

  bool ok = cameraApplyConfigJson(body);
  String camJson = cameraGetStatusJson();
  if (!ok) {
    String resp = "{\"ok\":false,\"error\":\"Failed to apply camera config\",\"camera\":";
    resp += camJson;
    resp += "}";
    return sendJsonResponse(req, HTTPD_400, resp);
  }

  // Return flat camera JSON augmented with ok:true and nested camera for full compatibility
  String resp = "{\"ok\":true,\"camera\":";
  resp += camJson;
  if (camJson.length() > 2 && camJson[0] == '{' && camJson[camJson.length() - 1] == '}') {
    resp += ",";
    resp += camJson.substring(1, camJson.length() - 1);
  }
  resp += "}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

static esp_err_t handleCameraReset(httpd_req_t* req) {
  if (!cameraIsReady()) {
    return sendJsonError(req, "503 Service Unavailable", "Camera not ready");
  }
  cameraResetDefaults();
  String camJson = cameraGetStatusJson();
  String resp = "{\"ok\":true,\"camera\":";
  resp += camJson;
  if (camJson.length() > 2 && camJson[0] == '{' && camJson[camJson.length() - 1] == '}') {
    resp += ",";
    resp += camJson.substring(1, camJson.length() - 1);
  }
  resp += "}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

static esp_err_t handleSnapshot(httpd_req_t* req) {
  if (!cameraIsReady()) {
    return sendJsonError(req, "503 Service Unavailable", "Camera not ready");
  }

  String saveParam, folderParam, prefixParam, flashParam, qualityParam;
  bool hasSave = getQueryParam(req, "save", saveParam);
  bool hasFolder = getQueryParam(req, "folder", folderParam);
  bool hasPrefix = getQueryParam(req, "prefix", prefixParam);
  bool hasFlash = getQueryParam(req, "flash", flashParam);
  bool hasQuality = getQueryParam(req, "quality", qualityParam);

  int overrideQuality = -1;
  int flashDuty = -1;
  if (hasQuality && qualityParam.length() > 0) {
    overrideQuality = qualityParam.toInt();
  }
  if (hasFlash && flashParam.length() > 0) {
    flashParam.toLowerCase();
    if (flashParam == "true" || flashParam == "on" || flashParam == "1") {
      flashDuty = 200;
    } else if (flashParam == "false" || flashParam == "off" || flashParam == "0") {
      flashDuty = 0;
    } else {
      flashDuty = flashParam.toInt();
    }
  }

  uint8_t* jpgBuf = nullptr;
  size_t jpgLen = 0;
  uint32_t seq = 0;
  bool captured = false;

  if (overrideQuality > 0 || flashDuty >= 0) {
    captured = cameraCaptureSingleJpeg(&jpgBuf, &jpgLen, overrideQuality, flashDuty);
  } else {
    captured = cameraCopyLatestFrame(&jpgBuf, &jpgLen, &seq, 0, 1500);
  }

  if (!captured || jpgBuf == nullptr || jpgLen == 0) {
    if (jpgBuf != nullptr) free(jpgBuf);
    return sendJsonError(req, "503 Service Unavailable", "Failed to capture snapshot");
  }

  String savedPath;
  if (hasSave) {
    saveParam.toLowerCase();
    if (saveParam == "sd" || saveParam == "1" || saveParam == "true") {
      String folder = (hasFolder && folderParam.length() > 0) ? folderParam : String(SD_DIR_PHOTOS);
      String prefix = (hasPrefix && prefixParam.length() > 0) ? prefixParam : String("SNAP");
      String sdErr;
      if (sdIsMounted()) {
        sdSaveJpegBuffer(jpgBuf, jpgLen, folder, prefix, savedPath, &sdErr);
      }
    }
  }

  addCorsHeaders(req);
  httpd_resp_set_type(req, "image/jpeg");
  httpd_resp_set_hdr(req, "Cache-Control", "no-store, no-cache, must-revalidate");
  httpd_resp_set_hdr(req, "Content-Disposition", "inline; filename=\"snapshot.jpg\"");
  if (savedPath.length() > 0) {
    httpd_resp_set_hdr(req, "X-Saved-Path", savedPath.c_str());
  }

  esp_err_t res = httpd_resp_send(req, reinterpret_cast<const char*>(jpgBuf), jpgLen);
  free(jpgBuf);
  return res;
}

// ============================================================================
// Port 80 Handlers: SD Card Management & Chunked File Streaming
// ============================================================================

static esp_err_t handleSdStatus(httpd_req_t* req) {
  if (sdIsMounted()) {
    sdRefreshStats();
  }
  return sendJsonResponse(req, HTTPD_200, sdStatusJson());
}

static esp_err_t handleSdMount(httpd_req_t* req) {
  bool mounted = sdMount();
  String sdJson = sdStatusJson();
  String resp = "{\"ok\":";
  resp += mounted ? "true" : "false";
  resp += ",\"mounted\":";
  resp += mounted ? "true" : "false";
  if (!mounted) {
    resp += ",\"error\":\"SD card not detected or mount failed\"";
  }
  resp += ",\"sd\":";
  resp += sdJson;
  resp += "}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

static esp_err_t handleSdFormat(httpd_req_t* req) {
  String body;
  if (!readRequestBody(req, body)) {
    return sendJsonError(req, HTTPD_400, "Failed to read format request body");
  }

  String confirm;
  if (!jsonGetString(body, "confirm", confirm) || !confirm.equals(SD_FORMAT_CONFIRM_STR)) {
    return sendJsonError(req, HTTPD_400, "Confirmation string FORMAT_SD required");
  }

  if (!verifyPairToken(req, body)) {
    return sendJsonError(req, "403 Forbidden", "Valid pair token required to format SD card");
  }

  String errOut;
  bool ok = sdFormatCard(errOut);
  String sdJson = sdStatusJson();

  if (!ok) {
    String resp = "{\"ok\":false,\"error\":\"";
    resp += jsonEscapeStr(errOut.length() > 0 ? errOut : String("FAT32 format failed"));
    resp += "\",\"sd\":";
    resp += sdJson;
    resp += "}";
    return sendJsonResponse(req, HTTPD_500, resp);
  }

  String resp = "{\"ok\":true,\"formatted\":true,\"sd\":";
  resp += sdJson;
  resp += "}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

static esp_err_t handleSdList(httpd_req_t* req) {
  String path = "/";
  getQueryParam(req, "path", path);
  if (path.length() == 0) path = "/";

  String json = sdListDirJson(path);
  return sendJsonResponse(req, HTTPD_200, json);
}

static esp_err_t handleSdDownload(httpd_req_t* req) {
  String rawPath;
  if (!getQueryParam(req, "path", rawPath) || rawPath.length() == 0) {
    return sendJsonError(req, HTTPD_400, "Missing query parameter: path");
  }

  String cleanPath;
  if (!sdSanitizePath(rawPath, cleanPath)) {
    return sendJsonError(req, "403 Forbidden", "Invalid or unsafe path");
  }

  if (!sdIsMounted()) {
    return sendJsonError(req, "503 Service Unavailable", "SD card not mounted");
  }

  String dlParam;
  bool asAttachment = false;
  if (getQueryParam(req, "download", dlParam)) {
    dlParam.toLowerCase();
    asAttachment = (dlParam == "1" || dlParam == "true" || dlParam == "yes");
  }

  if (!sdLock(5000)) {
    return sendJsonError(req, "503 Service Unavailable", "SD card busy");
  }

  File file = sdOpenFileForRead(cleanPath);
  if (!file) {
    sdUnlock();
    return sendJsonError(req, HTTPD_404, "File not found");
  }

  const size_t fileSize = file.size();
  const String contentType = sdGetContentType(cleanPath);
  const String baseName = extractBasename(cleanPath);

  String dispHdr = asAttachment ? "attachment; filename=\"" : "inline; filename=\"";
  dispHdr += baseName;
  dispHdr += "\"";

  char sizeHdr[24];
  snprintf(sizeHdr, sizeof(sizeHdr), "%u", static_cast<unsigned>(fileSize));

  uint8_t* chunkBuf = static_cast<uint8_t*>(malloc(SD_DOWNLOAD_CHUNK_BYTES));
  if (chunkBuf == nullptr) {
    file.close();
    sdUnlock();
    return sendJsonError(req, HTTPD_500, "Out of memory allocating download buffer");
  }

  addCorsHeaders(req);
  httpd_resp_set_type(req, contentType.c_str());
  httpd_resp_set_hdr(req, "Content-Disposition", dispHdr.c_str());
  httpd_resp_set_hdr(req, "X-File-Size", sizeHdr);
  httpd_resp_set_hdr(req, "Cache-Control", "no-cache");

  esp_err_t sendErr = ESP_OK;
  while (file.available()) {
    size_t n = file.read(chunkBuf, SD_DOWNLOAD_CHUNK_BYTES);
    if (n == 0) break;
    sendErr = httpd_resp_send_chunk(req, reinterpret_cast<const char*>(chunkBuf), n);
    if (sendErr != ESP_OK) {
      ESP_LOGW(TAG, "SD download aborted by client for %s", cleanPath.c_str());
      break;
    }
  }

  if (sendErr == ESP_OK) {
    sendErr = httpd_resp_send_chunk(req, nullptr, 0);
  }

  free(chunkBuf);
  file.close();
  sdUnlock();
  return sendErr;
}

static esp_err_t handleSdDeleteFile(httpd_req_t* req) {
  String path;
  if (!getQueryParam(req, "path", path) || path.length() == 0) {
    String body;
    if (req->content_len > 0 && readRequestBody(req, body)) {
      jsonGetString(body, "path", path);
    }
  }

  if (path.length() == 0) {
    return sendJsonError(req, HTTPD_400, "Missing path parameter");
  }

  String errOut;
  if (!sdDeletePath(path, &errOut)) {
    return sendJsonError(req, HTTPD_400,
                         errOut.length() > 0 ? errOut : String("Failed to delete path"));
  }

  String resp = "{\"ok\":true,\"deleted\":\"";
  resp += jsonEscapeStr(path);
  resp += "\"}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

static esp_err_t handleSdMkdir(httpd_req_t* req) {
  String body;
  if (!readRequestBody(req, body)) {
    return sendJsonError(req, HTTPD_400, "Failed to read request body");
  }

  String path;
  if (!jsonGetString(body, "path", path) || path.length() == 0) {
    getQueryParam(req, "path", path);
  }
  if (path.length() == 0) {
    return sendJsonError(req, HTTPD_400, "Missing path field");
  }

  String errOut;
  if (!sdMkdir(path, &errOut)) {
    return sendJsonError(req, HTTPD_400,
                         errOut.length() > 0 ? errOut : String("Failed to create directory"));
  }

  String resp = "{\"ok\":true,\"path\":\"";
  resp += jsonEscapeStr(path);
  resp += "\"}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

// ============================================================================
// Port 80 Handlers: SD Recording (Photo, MJPEG AVI Video, Timelapse)
// ============================================================================

static esp_err_t handleRecordPhoto(httpd_req_t* req) {
  String body;
  if (!readRequestBody(req, body)) {
    return sendJsonError(req, HTTPD_400, "Failed to read request body");
  }

  String folder = SD_DIR_PHOTOS;
  String prefix = "IMG";
  bool useFlash = false;
  int quality = 0;

  jsonGetString(body, "folder", folder);
  jsonGetString(body, "prefix", prefix);
  jsonGetBool(body, "flash", useFlash);
  jsonGetInt(body, "quality", quality);

  if (folder.length() == 0) folder = SD_DIR_PHOTOS;
  if (prefix.length() == 0) prefix = "IMG";

  String outPath;
  size_t outSize = 0;
  String errOut;
  if (!sdCapturePhoto(folder, prefix, useFlash, quality, outPath, outSize, &errOut)) {
    return sendJsonError(req, HTTPD_500,
                         errOut.length() > 0 ? errOut : String("Failed to save photo to SD"));
  }

  String resp;
  resp.reserve(256);
  resp += "{\"ok\":true,\"path\":\"";
  resp += jsonEscapeStr(outPath);
  resp += "\",\"file\":\"";
  resp += jsonEscapeStr(outPath);
  resp += "\",\"size\":";
  resp += String(static_cast<unsigned long>(outSize));
  resp += "}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

static esp_err_t handleRecordVideoStart(httpd_req_t* req) {
  String body;
  if (!readRequestBody(req, body)) {
    return sendJsonError(req, HTTPD_400, "Failed to read request body");
  }

  int fps = 10;
  uint32_t maxDurationS = 0;
  int quality = 0;
  String prefix = "VID";

  jsonGetInt(body, "fps", fps);
  jsonGetUInt32(body, "max_duration_s", maxDurationS);
  jsonGetInt(body, "quality", quality);
  jsonGetString(body, "prefix", prefix);
  if (prefix.length() == 0) prefix = "VID";

  String outPath;
  String errOut;
  if (!sdStartVideo(fps, maxDurationS, quality, prefix, &outPath, &errOut)) {
    return sendJsonError(req, "409 Conflict",
                         errOut.length() > 0 ? errOut : String("Failed to start video recording"));
  }

  String resp;
  resp.reserve(256);
  resp += "{\"ok\":true,\"recording\":true,\"path\":\"";
  resp += jsonEscapeStr(outPath);
  resp += "\",\"file\":\"";
  resp += jsonEscapeStr(outPath);
  resp += "\"}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

static esp_err_t handleRecordVideoStop(httpd_req_t* req) {
  String outPath;
  uint32_t outFrames = 0;
  bool stopped = sdStopVideo(&outPath, &outFrames);

  String resp;
  resp.reserve(256);
  resp += "{\"ok\":true,\"stopped\":";
  resp += stopped ? "true" : "false";
  resp += ",\"recording\":false,\"path\":\"";
  resp += jsonEscapeStr(outPath);
  resp += "\",\"file\":\"";
  resp += jsonEscapeStr(outPath);
  resp += "\",\"frames\":";
  resp += String(outFrames);
  resp += "}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

static esp_err_t handleRecordTimelapseStart(httpd_req_t* req) {
  String body;
  if (!readRequestBody(req, body)) {
    return sendJsonError(req, HTTPD_400, "Failed to read request body");
  }

  uint32_t intervalMs = 5000;
  uint32_t maxFrames = 0;
  uint32_t durationS = 0;
  int quality = 0;
  String mode = "folder";
  String prefix = "TL";
  bool useFlash = false;

  jsonGetUInt32(body, "interval_ms", intervalMs);
  jsonGetUInt32(body, "max_frames", maxFrames);
  jsonGetUInt32(body, "duration_s", durationS);
  jsonGetInt(body, "quality", quality);
  jsonGetString(body, "mode", mode);
  jsonGetString(body, "prefix", prefix);
  jsonGetBool(body, "flash", useFlash);

  if (mode.length() == 0) mode = "folder";
  if (prefix.length() == 0) prefix = "TL";

  String outTarget;
  String errOut;
  if (!sdStartTimelapse(intervalMs, maxFrames, durationS, quality, mode, prefix, useFlash,
                        &outTarget, &errOut)) {
    return sendJsonError(req, "409 Conflict",
                         errOut.length() > 0 ? errOut : String("Failed to start timelapse"));
  }

  String resp;
  resp.reserve(320);
  resp += "{\"ok\":true,\"timelapse_active\":true,\"target\":\"";
  resp += jsonEscapeStr(outTarget);
  resp += "\",\"path\":\"";
  resp += jsonEscapeStr(outTarget);
  resp += "\",\"folder\":\"";
  resp += jsonEscapeStr(outTarget);
  resp += "\",\"file\":\"";
  resp += jsonEscapeStr(outTarget);
  resp += "\",\"interval_ms\":";
  resp += String(intervalMs);
  resp += "}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

static esp_err_t handleRecordTimelapseStop(httpd_req_t* req) {
  String outTarget;
  uint32_t outCount = 0;
  bool stopped = sdStopTimelapse(&outTarget, &outCount);

  String resp;
  resp.reserve(256);
  resp += "{\"ok\":true,\"stopped\":";
  resp += stopped ? "true" : "false";
  resp += ",\"timelapse_active\":false,\"target\":\"";
  resp += jsonEscapeStr(outTarget);
  resp += "\",\"path\":\"";
  resp += jsonEscapeStr(outTarget);
  resp += "\",\"folder\":\"";
  resp += jsonEscapeStr(outTarget);
  resp += "\",\"file\":\"";
  resp += jsonEscapeStr(outTarget);
  resp += "\",\"count\":";
  resp += String(outCount);
  resp += "}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

// ============================================================================
// Port 80 Handlers: HW-508 Audio Engine
// ============================================================================

static esp_err_t handleAudioConfig(httpd_req_t* req) {
  String body;
  if (!readRequestBody(req, body)) {
    return sendJsonError(req, HTTPD_400, "Failed to read audio config body");
  }

  AudioState cur;
  WITH_STATE_LOCK({ cur = g_state.audio; });

  int pin = cur.pin;
  int diffPin = cur.diff_pin;
  bool differential = cur.differential;
  int volume = cur.volume;
  bool boost = (cur.boost != 0);
  int sampleRate = cur.sample_rate;
  String backendStr = String(cur.backend);

  jsonGetInt(body, "pin", pin);
  jsonGetInt(body, "diff_pin", diffPin);
  jsonGetBool(body, "differential", differential);
  jsonGetInt(body, "volume", volume);
  jsonGetBool(body, "boost", boost);
  jsonGetInt(body, "sample_rate", sampleRate);
  jsonGetString(body, "backend", backendStr);

  if (!audioConfigure(pin, diffPin, differential, volume, boost, sampleRate, backendStr.c_str())) {
    return sendJsonError(req, HTTPD_400, "Invalid audio configuration or disallowed GPIO pin");
  }

  AudioState updated;
  WITH_STATE_LOCK({ updated = g_state.audio; });

  String resp = "{\"ok\":true,\"audio\":";
  resp += buildAudioStateJson(updated, audioGetBufferPct());
  resp += "}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

static esp_err_t handleAudioTone(httpd_req_t* req) {
  String body;
  if (!readRequestBody(req, body)) {
    return sendJsonError(req, HTTPD_400, "Failed to read audio tone body");
  }

  int freq = AUDIO_DEFAULT_TONE_FREQ_HZ;
  int durationMs = 500;
  int duty = 50;
  bool diffBool = false;
  int diffOverride = -1;

  jsonGetInt(body, "freq", freq);
  jsonGetInt(body, "duration_ms", durationMs);
  if (jsonGetInt(body, "duty", duty)) {
    // Support both 1..100 percentage (Studio UI) and 0..255 8-bit duty (Rescue UI)
    if (duty > 100) {
      duty = (duty * 100) / 255;
    }
  }
  if (jsonGetBool(body, "differential", diffBool)) {
    diffOverride = diffBool ? 1 : 0;
  }

  if (!audioPlayTone(freq, durationMs, duty, diffOverride)) {
    return sendJsonError(req, HTTPD_500, "Failed to play tone");
  }

  char buf[160];
  snprintf(buf, sizeof(buf),
           "{\"ok\":true,\"freq\":%d,\"duration_ms\":%d,\"duty\":%d}",
           freq, durationMs, duty);
  return sendJsonResponse(req, HTTPD_200, String(buf));
}

static esp_err_t handleAudioSiren(httpd_req_t* req) {
  String body;
  if (!readRequestBody(req, body)) {
    return sendJsonError(req, HTTPD_400, "Failed to read audio siren body");
  }

  String pattern;
  String melody;
  int durationMs = 5000;
  int freqMin = 2000;
  int freqMax = 4000;

  jsonGetString(body, "pattern", pattern);
  jsonGetString(body, "melody", melody);
  jsonGetInt(body, "duration_ms", durationMs);
  jsonGetInt(body, "freq_min", freqMin);
  jsonGetInt(body, "freq_max", freqMax);

  pattern.trim();
  melody.trim();
  if (pattern.length() == 0 && melody.length() == 0) {
    pattern = "alarm";
  }

  if (!audioPlaySiren(pattern, melody, durationMs, freqMin, freqMax)) {
    return sendJsonError(req, HTTPD_400, "Unknown siren pattern or melody");
  }

  String resp = "{\"ok\":true,\"pattern\":\"";
  resp += jsonEscapeStr(pattern);
  resp += "\",\"melody\":\"";
  resp += jsonEscapeStr(melody);
  resp += "\"}";
  return sendJsonResponse(req, HTTPD_200, resp);
}

static esp_err_t handleAudioPcmHttp(httpd_req_t* req) {
  const size_t totalLen = req->content_len;
  if (totalLen == 0) {
    return sendJsonResponse(req, HTTPD_200,
                            "{\"ok\":true,\"received\":0,\"accepted\":0,\"buffer_pct\":" +
                                String(audioGetBufferPct()) + "}");
  }
  if (totalLen > MAX_PCM_HTTP_BYTES) {
    return sendJsonError(req, "413 Payload Too Large", "PCM chunk exceeds 32 KB limit");
  }

  const size_t bufCap = (totalLen < PCM_HTTP_CHUNK_BYTES) ? totalLen : PCM_HTTP_CHUNK_BYTES;
  uint8_t* buf = static_cast<uint8_t*>(malloc(bufCap));
  if (buf == nullptr) {
    return sendJsonError(req, HTTPD_500, "Out of memory allocating PCM buffer");
  }

  size_t remaining = totalLen;
  size_t received = 0;
  size_t accepted = 0;
  int timeouts = 0;

  while (remaining > 0) {
    size_t want = (remaining < bufCap) ? remaining : bufCap;
    int r = httpd_req_recv(req, reinterpret_cast<char*>(buf), want);
    if (r > 0) {
      received += static_cast<size_t>(r);
      remaining -= static_cast<size_t>(r);
      accepted += audioPushPcm(buf, static_cast<size_t>(r));
      timeouts = 0;
    } else if (r == HTTPD_SOCK_ERR_TIMEOUT) {
      if (++timeouts > 3) {
        free(buf);
        return sendJsonError(req, HTTPD_408, "Timeout receiving PCM payload");
      }
      continue;
    } else {
      free(buf);
      return ESP_FAIL;
    }
  }

  free(buf);

  char resp[160];
  snprintf(resp, sizeof(resp),
           "{\"ok\":true,\"received\":%u,\"accepted\":%u,\"buffer_pct\":%d}",
           static_cast<unsigned>(received),
           static_cast<unsigned>(accepted),
           audioGetBufferPct());
  return sendJsonResponse(req, HTTPD_200, String(resp));
}

static esp_err_t handleAudioStop(httpd_req_t* req) {
  audioStop();
  return sendJsonResponse(req, HTTPD_200, "{\"ok\":true,\"mode\":\"idle\"}");
}

// ============================================================================
// Port 81 Handlers: Async MJPEG Stream, Single /jpg, Binary Audio WebSocket
// ============================================================================

static void streamWorkerTask(void* arg) {
  httpd_req_t* req = static_cast<httpd_req_t*>(arg);
  if (req == nullptr) {
    s_activeStreams.fetch_sub(1, std::memory_order_acq_rel);
    vTaskDelete(nullptr);
    return;
  }

  cameraOnStreamClientChange(+1);

  int sockfd = httpd_req_to_sockfd(req);
  if (sockfd >= 0) {
    int nodelay = 1;
    setsockopt(sockfd, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
  }

  addCorsHeaders(req);
  httpd_resp_set_type(req, "multipart/x-mixed-replace; boundary=frame");
  httpd_resp_set_hdr(req, "Cache-Control", "no-store, no-cache, must-revalidate");
  httpd_resp_set_hdr(req, "Pragma", "no-cache");

  uint32_t lastSeq = 0;
  int consecutiveTimeouts = 0;
  bool clientAlive = true;
  char partHdr[128];

  while (s_running.load(std::memory_order_acquire) && clientAlive) {
    uint8_t* jpgBuf = nullptr;
    size_t jpgLen = 0;
    uint32_t seq = 0;

    if (!cameraCopyLatestFrame(&jpgBuf, &jpgLen, &seq, lastSeq, 1000)) {
      if (!s_running.load(std::memory_order_acquire)) break;
      if (++consecutiveTimeouts > 15) {
        ESP_LOGW(TAG, "Stream worker closing after 15s frame starvation");
        break;
      }
      continue;
    }

    consecutiveTimeouts = 0;
    if (jpgBuf == nullptr || jpgLen == 0) {
      if (jpgBuf != nullptr) free(jpgBuf);
      continue;
    }

    int hdrLen = snprintf(partHdr, sizeof(partHdr),
                          "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: %u\r\n\r\n",
                          static_cast<unsigned>(jpgLen));

    esp_err_t res = httpd_resp_send_chunk(req, partHdr, hdrLen);
    if (res == ESP_OK) {
      res = httpd_resp_send_chunk(req, reinterpret_cast<const char*>(jpgBuf), jpgLen);
    }
    if (res == ESP_OK) {
      res = httpd_resp_send_chunk(req, "\r\n", 2);
    }

    // Always release frame copy immediately after sending (or on disconnect)
    free(jpgBuf);
    jpgBuf = nullptr;

    if (res != ESP_OK) {
      clientAlive = false;
      break;
    }

    lastSeq = seq;
  }

  if (clientAlive) {
    httpd_resp_send_chunk(req, nullptr, 0);
  }
  httpd_req_async_handler_complete(req);

  cameraOnStreamClientChange(-1);
  s_activeStreams.fetch_sub(1, std::memory_order_acq_rel);
  vTaskDelete(nullptr);
}

static esp_err_t handleStream(httpd_req_t* req) {
  if (!cameraIsReady()) {
    return sendJsonError(req, "503 Service Unavailable", "Camera not ready");
  }

  uint32_t prev = s_activeStreams.fetch_add(1, std::memory_order_acq_rel);
  if (prev >= STREAM_MAX_CLIENTS) {
    s_activeStreams.fetch_sub(1, std::memory_order_acq_rel);
    return sendJsonError(req, "503 Service Unavailable", "Maximum concurrent MJPEG streams reached");
  }

  httpd_req_t* asyncReq = nullptr;
  esp_err_t err = httpd_req_async_handler_begin(req, &asyncReq);
  if (err != ESP_OK || asyncReq == nullptr) {
    s_activeStreams.fetch_sub(1, std::memory_order_acq_rel);
    return sendJsonError(req, HTTPD_500, "Failed to start async MJPEG stream");
  }

  BaseType_t ok = xTaskCreatePinnedToCore(
      streamWorkerTask, "mjpeg_stream", STREAM_WORKER_STACK_BYTES, asyncReq, 4, nullptr, 0);
  if (ok != pdPASS) {
    sendJsonError(asyncReq, HTTPD_500, "Failed to spawn stream worker task");
    httpd_req_async_handler_complete(asyncReq);
    s_activeStreams.fetch_sub(1, std::memory_order_acq_rel);
    return ESP_OK;
  }

  return ESP_OK;
}

static esp_err_t handleStreamJpg(httpd_req_t* req) {
  if (!cameraIsReady()) {
    return sendJsonError(req, "503 Service Unavailable", "Camera not ready");
  }

  uint8_t* jpgBuf = nullptr;
  size_t jpgLen = 0;
  uint32_t seq = 0;

  if (!cameraCopyLatestFrame(&jpgBuf, &jpgLen, &seq, 0, 1500) || jpgBuf == nullptr || jpgLen == 0) {
    if (jpgBuf != nullptr) free(jpgBuf);
    return sendJsonError(req, "503 Service Unavailable", "Failed to capture JPEG frame");
  }

  addCorsHeaders(req);
  httpd_resp_set_type(req, "image/jpeg");
  httpd_resp_set_hdr(req, "Cache-Control", "no-store, no-cache, must-revalidate");
  httpd_resp_set_hdr(req, "Content-Disposition", "inline; filename=\"frame.jpg\"");

  esp_err_t res = httpd_resp_send(req, reinterpret_cast<const char*>(jpgBuf), jpgLen);
  free(jpgBuf);
  return res;
}

static esp_err_t handleWsAudio(httpd_req_t* req) {
  // Initial HTTP -> WebSocket upgrade notification
  if (req->method == HTTP_GET) {
    int sockfd = httpd_req_to_sockfd(req);
    if (sockfd >= 0) {
      int nodelay = 1;
      setsockopt(sockfd, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
    }
    ESP_LOGI(TAG, "Audio WebSocket client connected (fd=%d)", sockfd);
    return ESP_OK;
  }

  httpd_ws_frame_t pkt = {};
  pkt.payload = nullptr;
  esp_err_t ret = httpd_ws_recv_frame(req, &pkt, 0);
  if (ret != ESP_OK) {
    ESP_LOGW(TAG, "WS header recv failed: %s", esp_err_to_name(ret));
    return ret;
  }

  if (pkt.len > WS_MAX_FRAME_BYTES) {
    ESP_LOGW(TAG, "WS frame too large (%u bytes), closing", static_cast<unsigned>(pkt.len));
    return ESP_ERR_NO_MEM;
  }

  uint8_t* heapBuf = nullptr;
  uint8_t* payloadBuf = nullptr;

  if (pkt.len > 0) {
    if (pkt.len < WS_STATIC_BUF_BYTES) {
      payloadBuf = s_wsStaticRxBuf;
    } else {
      heapBuf = static_cast<uint8_t*>(malloc(pkt.len + 1));
      if (heapBuf == nullptr) {
        return ESP_ERR_NO_MEM;
      }
      payloadBuf = heapBuf;
    }

    pkt.payload = payloadBuf;
    ret = httpd_ws_recv_frame(req, &pkt, pkt.len);
    if (ret != ESP_OK) {
      if (heapBuf != nullptr) free(heapBuf);
      ESP_LOGW(TAG, "WS payload recv failed: %s", esp_err_to_name(ret));
      return ret;
    }
    payloadBuf[pkt.len] = '\0';
  }

  esp_err_t result = ESP_OK;

  switch (pkt.type) {
    case HTTPD_WS_TYPE_BINARY:
      if (pkt.len > 0 && payloadBuf != nullptr) {
        audioPushPcm(payloadBuf, pkt.len);
      }
      break;

    case HTTPD_WS_TYPE_TEXT:
      if (payloadBuf != nullptr && pkt.len > 0) {
        String cmd(reinterpret_cast<const char*>(payloadBuf));
        cmd.trim();
        if (cmd.equalsIgnoreCase("STOP")) {
          audioStop();
        } else if (cmd.equalsIgnoreCase("PING")) {
          static const char kPongTxt[] = "PONG";
          httpd_ws_frame_t pongTxt = {};
          pongTxt.final = true;
          pongTxt.fragmented = false;
          pongTxt.type = HTTPD_WS_TYPE_TEXT;
          pongTxt.payload = reinterpret_cast<uint8_t*>(const_cast<char*>(kPongTxt));
          pongTxt.len = sizeof(kPongTxt) - 1;
          result = httpd_ws_send_frame(req, &pongTxt);
        }
      }
      break;

    case HTTPD_WS_TYPE_PING: {
      httpd_ws_frame_t pong = {};
      pong.final = true;
      pong.fragmented = false;
      pong.type = HTTPD_WS_TYPE_PONG;
      pong.payload = payloadBuf;
      pong.len = pkt.len;
      result = httpd_ws_send_frame(req, &pong);
      break;
    }

    case HTTPD_WS_TYPE_PONG:
      // Keep-alive acknowledged
      break;

    case HTTPD_WS_TYPE_CLOSE: {
      httpd_ws_frame_t closeResp = {};
      closeResp.final = true;
      closeResp.fragmented = false;
      closeResp.type = HTTPD_WS_TYPE_CLOSE;
      closeResp.payload = nullptr;
      closeResp.len = 0;
      httpd_ws_send_frame(req, &closeResp);
      break;
    }

    default:
      break;
  }

  if (heapBuf != nullptr) {
    free(heapBuf);
  }
  return result;
}

// ============================================================================
// URI Registration Helpers
// ============================================================================

static bool registerUri(httpd_handle_t server,
                        const char* uri,
                        httpd_method_t method,
                        esp_err_t (*handler)(httpd_req_t*),
                        bool isWebSocket = false) {
  httpd_uri_t desc = {};
  desc.uri = uri;
  desc.method = method;
  desc.handler = handler;
  desc.user_ctx = nullptr;
#if CONFIG_HTTPD_WS_SUPPORT
  desc.is_websocket = isWebSocket;
  desc.handle_ws_control_frames = isWebSocket;
#endif
  esp_err_t err = httpd_register_uri_handler(server, &desc);
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "Failed to register %s (method %d): %s", uri, static_cast<int>(method),
             esp_err_to_name(err));
    return false;
  }
  return true;
}

static esp_err_t handleLedControl(httpd_req_t* req) {
  String body;
  if (!readRequestBody(req, body)) {
    return sendJsonError(req, HTTPD_400, "Failed to read request body");
  }

  String mode;
  if (jsonGetString(body, "mode", mode) || jsonGetString(body, "status_led_mode", mode)) {
    if (!systemSetStatusLedMode(mode.c_str())) {
      return sendJsonError(req, HTTPD_400, "Invalid LED mode (use auto, on, off, blink)");
    }
  }

  bool ledBool = false;
  if (jsonGetBool(body, "on", ledBool) || jsonGetBool(body, "status_led_on", ledBool)) {
    systemSetStatusLedMode(ledBool ? "on" : "off");
  }

  int flashDuty = -1;
  if (jsonGetInt(body, "flash_duty", flashDuty)) {
    if (flashDuty < 0) flashDuty = 0;
    if (flashDuty > 255) flashDuty = 255;
    cameraSetFlash(static_cast<uint8_t>(flashDuty));
  }

  AppState snap;
  WITH_STATE_LOCK({ snap = g_state; });

  String json;
  json.reserve(192);
  json += "{\"ok\":true,\"status_led_mode\":\"";
  json += jsonEscapeStr(snap.system.status_led_mode);
  json += "\",\"status_led_on\":";
  json += snap.system.status_led_on ? "true" : "false";
  json += ",\"flash_duty\":";
  json += String(static_cast<unsigned>(snap.camera.flash_duty));
  json += "}";
  return sendJsonResponse(req, HTTPD_200, json);
}

static bool startApiServer() {
  if (s_apiServer != nullptr) return true;

  httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
  cfg.server_port = HTTP_API_PORT;
  cfg.ctrl_port = ESP_HTTPD_DEF_CTRL_PORT;
  cfg.max_uri_handlers = HTTP_API_MAX_URI_HANDLERS;
  cfg.max_resp_headers = 16;
  cfg.stack_size = HTTP_API_STACK_SIZE;
  cfg.core_id = 0;
  cfg.lru_purge_enable = true;
  cfg.max_open_sockets = 4;
  cfg.recv_wait_timeout = 10;
  cfg.send_wait_timeout = 10;
  cfg.uri_match_fn = httpd_uri_match_wildcard;

  esp_err_t err = httpd_start(&s_apiServer, &cfg);
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "Failed to start Port %u API server: %s", HTTP_API_PORT, esp_err_to_name(err));
    s_apiServer = nullptr;
    return false;
  }

  bool ok = true;
  // Wildcard CORS preflight
  ok &= registerUri(s_apiServer, "/*", HTTP_OPTIONS, handleOptions);
  ok &= registerUri(s_apiServer, "*", HTTP_OPTIONS, handleOptions);

  // Full embedded gzipped Studio UI (works directly on phone with ZERO Mac!) + lightweight /rescue
  ok &= registerUri(s_apiServer, "/", HTTP_GET, handleStudioAsset);
  ok &= registerUri(s_apiServer, "/index.html", HTTP_GET, handleStudioAsset);
  ok &= registerUri(s_apiServer, "/manifest.json", HTTP_GET, handleStudioAsset);
  ok &= registerUri(s_apiServer, "/css/*", HTTP_GET, handleStudioAsset);
  ok &= registerUri(s_apiServer, "/js/*", HTTP_GET, handleStudioAsset);
  ok &= registerUri(s_apiServer, "/rescue", HTTP_GET, handleRescue);

  // Identity, pairing & status
  ok &= registerUri(s_apiServer, "/api/identity", HTTP_GET, handleIdentity);
  ok &= registerUri(s_apiServer, "/api/pair/bind", HTTP_POST, handlePairBind);
  ok &= registerUri(s_apiServer, "/api/status", HTTP_GET, handleStatus);

  // Camera control & snapshot
  ok &= registerUri(s_apiServer, "/api/camera/resolutions", HTTP_GET, handleCameraResolutions);
  ok &= registerUri(s_apiServer, "/api/camera/config", HTTP_POST, handleCameraConfig);
  ok &= registerUri(s_apiServer, "/api/camera/reset", HTTP_POST, handleCameraReset);
  ok &= registerUri(s_apiServer, "/api/snapshot", HTTP_GET, handleSnapshot);

  // SD card management & chunked file streaming
  ok &= registerUri(s_apiServer, "/api/sd/status", HTTP_GET, handleSdStatus);
  ok &= registerUri(s_apiServer, "/api/sd/mount", HTTP_POST, handleSdMount);
  ok &= registerUri(s_apiServer, "/api/sd/format", HTTP_POST, handleSdFormat);
  ok &= registerUri(s_apiServer, "/api/sd/list", HTTP_GET, handleSdList);
  ok &= registerUri(s_apiServer, "/api/sd/download", HTTP_GET, handleSdDownload);
  ok &= registerUri(s_apiServer, "/api/sd/file", HTTP_DELETE, handleSdDeleteFile);
  ok &= registerUri(s_apiServer, "/api/sd/mkdir", HTTP_POST, handleSdMkdir);

  // SD recording (photo, AVI video, timelapse)
  ok &= registerUri(s_apiServer, "/api/record/photo", HTTP_POST, handleRecordPhoto);
  ok &= registerUri(s_apiServer, "/api/record/video/start", HTTP_POST, handleRecordVideoStart);
  ok &= registerUri(s_apiServer, "/api/record/video/stop", HTTP_POST, handleRecordVideoStop);
  ok &= registerUri(s_apiServer, "/api/record/timelapse/start", HTTP_POST,
                    handleRecordTimelapseStart);
  ok &= registerUri(s_apiServer, "/api/record/timelapse/stop", HTTP_POST,
                    handleRecordTimelapseStop);

  // HW-508 audio endpoints
  ok &= registerUri(s_apiServer, "/api/audio/config", HTTP_POST, handleAudioConfig);
  ok &= registerUri(s_apiServer, "/api/audio/tone", HTTP_POST, handleAudioTone);
  ok &= registerUri(s_apiServer, "/api/audio/siren", HTTP_POST, handleAudioSiren);
  ok &= registerUri(s_apiServer, "/api/audio/pcm", HTTP_POST, handleAudioPcmHttp);
  ok &= registerUri(s_apiServer, "/api/audio/stop", HTTP_POST, handleAudioStop);

  // System control & built-in LEDs (GPIO 33 + GPIO 4)
  ok &= registerUri(s_apiServer, "/api/led", HTTP_POST, handleLedControl);
  ok &= registerUri(s_apiServer, "/api/system/reboot", HTTP_POST, handleSystemReboot);

  if (!ok) {
    ESP_LOGE(TAG, "One or more Port %u URI handlers failed to register", HTTP_API_PORT);
  } else {
    ESP_LOGI(TAG, "Port %u Control/API/UI server started", HTTP_API_PORT);
  }
  return ok;
}

static bool startStreamServer() {
  if (s_streamServer != nullptr) return true;

  httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
  cfg.server_port = HTTP_STREAM_PORT;
  cfg.ctrl_port = ESP_HTTPD_DEF_CTRL_PORT + 1;
  cfg.max_uri_handlers = HTTP_STREAM_MAX_URI_HANDLERS;
  cfg.max_resp_headers = 12;
  cfg.stack_size = HTTP_STREAM_STACK_SIZE;
  cfg.core_id = 0;
  cfg.lru_purge_enable = true;
  cfg.max_open_sockets = 5;
  cfg.recv_wait_timeout = 10;
  cfg.send_wait_timeout = 10;
  cfg.uri_match_fn = httpd_uri_match_wildcard;

  esp_err_t err = httpd_start(&s_streamServer, &cfg);
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "Failed to start Port %u Stream/WS server: %s", HTTP_STREAM_PORT,
             esp_err_to_name(err));
    s_streamServer = nullptr;
    return false;
  }

  bool ok = true;
  ok &= registerUri(s_streamServer, "/*", HTTP_OPTIONS, handleOptions);
  ok &= registerUri(s_streamServer, STREAM_HTTP_PATH, HTTP_GET, handleStream);
  ok &= registerUri(s_streamServer, JPG_HTTP_PATH, HTTP_GET, handleStreamJpg);
  ok &= registerUri(s_streamServer, AUDIO_WS_PATH, HTTP_GET, handleWsAudio, true);

  if (!ok) {
    ESP_LOGE(TAG, "One or more Port %u URI handlers failed to register", HTTP_STREAM_PORT);
  } else {
    ESP_LOGI(TAG, "Port %u MJPEG Stream & Audio WebSocket server started", HTTP_STREAM_PORT);
  }
  return ok;
}

}  // namespace

// ============================================================================
// Public WebServer Lifecycle API
// ============================================================================

bool webServerInit() {
  return webServerStart();
}

bool webServerStart() {
  s_running.store(true, std::memory_order_release);
  bool apiOk = startApiServer();
  bool streamOk = startStreamServer();
  if (!apiOk || !streamOk) {
    ESP_LOGW(TAG, "webServerStart partial status: api=%d stream=%d", apiOk, streamOk);
  }
  return apiOk && streamOk;
}

void webServerStop() {
  s_running.store(false, std::memory_order_release);

  // Give active async stream workers a brief window to notice s_running == false
  uint32_t waitedMs = 0;
  while (s_activeStreams.load(std::memory_order_acquire) > 0 && waitedMs < 1500) {
    vTaskDelay(pdMS_TO_TICKS(50));
    waitedMs += 50;
  }

  if (s_streamServer != nullptr) {
    httpd_stop(s_streamServer);
    s_streamServer = nullptr;
  }
  if (s_apiServer != nullptr) {
    httpd_stop(s_apiServer);
    s_apiServer = nullptr;
  }
}

bool webServerIsRunning() {
  return (s_apiServer != nullptr) && (s_streamServer != nullptr);
}

bool webServerIsApiRunning() {
  return s_apiServer != nullptr;
}

bool webServerIsStreamRunning() {
  return s_streamServer != nullptr;
}

uint32_t webServerActiveStreamCount() {
  return s_activeStreams.load(std::memory_order_acquire);
}

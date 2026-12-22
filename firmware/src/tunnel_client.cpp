#include "tunnel_client.h"

#include <WiFi.h>
#include <WiFiClient.h>
#include <WiFiUdp.h>
#include <esp_random.h>
#include <lwip/sockets.h>
#include <mbedtls/base64.h>
#include <atomic>
#include <string.h>

#include "app_state.h"
#include "audio_hw508.h"
#include "camera_manager.h"
#include "config.h"
#include "wifi_manager.h"

namespace {

constexpr uint8_t FRAME_TYPE_JPEG       = 0x01;
constexpr uint8_t FRAME_TYPE_RPC_RESP   = 0x02;
constexpr uint8_t FRAME_TYPE_AUDIO_PCM  = 0x03;

constexpr uint32_t kGistRefreshMs       = 8000UL;
constexpr uint32_t kHeartbeatIntervalMs = 5000UL;
constexpr uint32_t kRpcChunkMaxBytes    = 24576U;
constexpr uint16_t kUdpVideoPort        = 8788;
constexpr size_t   kUdpChunkPayload     = 1360;

std::atomic<bool> s_connected{false};
std::atomic<bool> s_streamWanted{false};
char s_tunnelHost[128] = "";
TaskHandle_t s_tunnelTask = nullptr;
WiFiClient* s_cli = nullptr;
WiFiUDP s_videoUdp;
bool s_udpBegun = false;
bool s_udpReady = false;
uint32_t s_lastUdpHelloMs = 0;
uint32_t s_lastUdpAckMs = 0;
uint32_t s_udpFrameId = 1;
IPAddress s_relayIp;
uint8_t* s_txBuf = nullptr;
size_t s_txBufCap = 0;

bool ensureTxBuf(size_t needed) {
  if (s_txBuf != nullptr && s_txBufCap >= needed) return true;
  size_t newCap = max(needed + 16384, static_cast<size_t>(131072));
  uint8_t* next = static_cast<uint8_t*>(
      psramFound() ? heap_caps_malloc(newCap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) : malloc(newCap));
  if (!next) next = static_cast<uint8_t*>(malloc(newCap));
  if (!next) return false;
  if (s_txBuf) free(s_txBuf);
  s_txBuf = next;
  s_txBufCap = newCap;
  return true;
}

// Fast 32-bit word XOR masking (~4x faster than byte loop)
inline void xorMaskFast(uint8_t* dst, const uint8_t* src, size_t len, const uint8_t mask[4], size_t phase) {
  size_t i = 0;
  while (i < len && ((reinterpret_cast<uintptr_t>(dst + i) & 3U) != 0 || ((phase + i) & 3U) != 0)) {
    dst[i] = src[i] ^ mask[(phase + i) & 3U];
    ++i;
  }
  uint32_t m32;
  memcpy(&m32, mask, 4);
  while (i + 4 <= len) {
    uint32_t v;
    memcpy(&v, src + i, 4);
    v ^= m32;
    memcpy(dst + i, &v, 4);
    i += 4;
  }
  while (i < len) {
    dst[i] = src[i] ^ mask[(phase + i) & 3U];
    ++i;
  }
}

// Helper: read exact N bytes from WiFiClient with timeout
bool readExact(WiFiClient& cli, uint8_t* dst, size_t n, uint32_t timeoutMs) {
  size_t got = 0;
  uint32_t start = millis();
  while (got < n) {
    if (!cli.connected() && cli.available() == 0) return false;
    int avail = cli.available();
    if (avail > 0) {
      int r = cli.read(dst + got, min(static_cast<size_t>(avail), n - got));
      if (r > 0) {
        got += static_cast<size_t>(r);
        start = millis();
        continue;
      }
    }
    if (millis() - start >= timeoutMs) return false;
    vTaskDelay(pdMS_TO_TICKS(2));
  }
  return true;
}

// Helper: write all bytes reliably in large full-MSS bursts (maximum TCP window throughput!)
bool writeAll(WiFiClient& cli, const uint8_t* data, size_t len) {
  size_t off = 0;
  uint32_t lastProgress = millis();
  while (off < len) {
    if (!cli.connected()) return false;
    size_t chunk = min(static_cast<size_t>(16384), len - off);
    size_t w = cli.write(data + off, chunk);
    if (w > 0) {
      off += w;
      lastProgress = millis();
    } else {
      if (millis() - lastProgress > 3000UL) return false;
      taskYIELD();
      vTaskDelay(1);
    }
  }
  return true;
}

// Send masked RFC6455 client frame (clients MUST mask frames per RFC6455!)
bool wsSendFrame(WiFiClient& cli, uint8_t opcode, const uint8_t* payload, size_t len) {
  uint8_t hdr[14];
  size_t hdrLen = 0;
  hdr[hdrLen++] = 0x80 | (opcode & 0x0F);

  if (len < 126) {
    hdr[hdrLen++] = 0x80 | static_cast<uint8_t>(len);
  } else if (len <= 65535) {
    hdr[hdrLen++] = 0x80 | 126;
    hdr[hdrLen++] = static_cast<uint8_t>((len >> 8) & 0xFF);
    hdr[hdrLen++] = static_cast<uint8_t>(len & 0xFF);
  } else {
    hdr[hdrLen++] = 0x80 | 127;
    for (int i = 7; i >= 0; --i) {
      hdr[hdrLen++] = static_cast<uint8_t>((static_cast<uint64_t>(len) >> (i * 8)) & 0xFF);
    }
  }

  uint32_t rnd = esp_random();
  uint8_t mask[4] = {
    static_cast<uint8_t>(rnd & 0xFF),
    static_cast<uint8_t>((rnd >> 8) & 0xFF),
    static_cast<uint8_t>((rnd >> 16) & 0xFF),
    static_cast<uint8_t>((rnd >> 24) & 0xFF)
  };
  memcpy(hdr + hdrLen, mask, 4);
  hdrLen += 4;

  if (!writeAll(cli, hdr, hdrLen)) return false;

  // Mask & send in 2KB chunks so we don't allocate huge buffers
  uint8_t tmp[2048];
  size_t off = 0;
  while (off < len) {
    size_t n = min(sizeof(tmp), len - off);
    for (size_t i = 0; i < n; ++i) {
      tmp[i] = payload[off + i] ^ mask[(off + i) & 3];
    }
    if (!writeAll(cli, tmp, n)) return false;
    off += n;
  }
  return true;
}

// Send masked binary frame with 1-byte prefix + payload in ONE single full-MSS burst!
bool wsSendBinaryWithPrefix(WiFiClient& cli, uint8_t prefix, const uint8_t* payload, size_t len) {
  const size_t totalLen = 1 + len;
  if (!ensureTxBuf(14 + totalLen)) return false;

  uint8_t* out = s_txBuf;
  size_t hdrLen = 0;
  out[hdrLen++] = 0x82;  // FIN + binary

  if (totalLen < 126) {
    out[hdrLen++] = 0x80 | static_cast<uint8_t>(totalLen);
  } else if (totalLen <= 65535) {
    out[hdrLen++] = 0x80 | 126;
    out[hdrLen++] = static_cast<uint8_t>((totalLen >> 8) & 0xFF);
    out[hdrLen++] = static_cast<uint8_t>(totalLen & 0xFF);
  } else {
    out[hdrLen++] = 0x80 | 127;
    for (int i = 7; i >= 0; --i) {
      out[hdrLen++] = static_cast<uint8_t>((static_cast<uint64_t>(totalLen) >> (i * 8)) & 0xFF);
    }
  }

  uint32_t rnd = esp_random();
  uint8_t mask[4] = {
    static_cast<uint8_t>(rnd & 0xFF),
    static_cast<uint8_t>((rnd >> 8) & 0xFF),
    static_cast<uint8_t>((rnd >> 16) & 0xFF),
    static_cast<uint8_t>((rnd >> 24) & 0xFF)
  };
  memcpy(out + hdrLen, mask, 4);
  hdrLen += 4;

  out[hdrLen] = prefix ^ mask[0];
  xorMaskFast(out + hdrLen + 1, payload, len, mask, 1);

  return writeAll(cli, out, hdrLen + totalLen);
}

bool wsSendText(WiFiClient& cli, const String& s) {
  return wsSendFrame(cli, 0x01, reinterpret_cast<const uint8_t*>(s.c_str()), s.length());
}

// Perform RFC6455 WebSocket upgrade over TLS to wss://<host>/esp32cam/ws/esp-uplink?...
bool connectWssUplink(WiFiClient& cli, const char* host) {
  cli.stop();
  cli.setTimeout(10);

  Serial.printf("[Tunnel] Connecting WS to %s:%u...\n", host, static_cast<unsigned>(RELAY_PORT));
  if (!cli.connect(host, RELAY_PORT)) {
    Serial.printf("[Tunnel] TCP connect failed to %s:%u\n", host, static_cast<unsigned>(RELAY_PORT));
    return false;
  }
  cli.setNoDelay(true);
  int fd = cli.fd();
  if (fd >= 0) {
    int sndBuf = 65536;
    setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &sndBuf, sizeof(sndBuf));
    int ka = 1;
    int idle = 10;
    int intvl = 5;
    int cnt = 2;
    setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &ka, sizeof(ka));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof(idle));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &intvl, sizeof(intvl));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &cnt, sizeof(cnt));
  }

  uint8_t keyRaw[16];
  for (int i = 0; i < 16; i += 4) {
    uint32_t r = esp_random();
    memcpy(keyRaw + i, &r, 4);
  }
  unsigned char keyB64[32] = {0};
  size_t keyOutLen = 0;
  mbedtls_base64_encode(keyB64, sizeof(keyB64) - 1, &keyOutLen, keyRaw, sizeof(keyRaw));

  String mac = wifiGetMacString();
  String req = "GET ";
  req += TUNNEL_WS_PATH;
  req += "?device_id=";
  req += DEVICE_ID;
  req += "&mac=";
  req += mac;
  req += "&token=";
  req += PAIR_TOKEN;
  req += " HTTP/1.1\r\nHost: ";
  req += host;
  req += "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ";
  req += reinterpret_cast<const char*>(keyB64);
  req += "\r\nUser-Agent: ESP32CAM-7F9D5C\r\n\r\n";

  cli.print(req);

  // Read HTTP 101 Switching Protocols response headers
  String statusLine;
  uint32_t start = millis();
  while (millis() - start < 8000UL) {
    if (cli.available()) {
      statusLine = cli.readStringUntil('\n');
      break;
    }
    vTaskDelay(pdMS_TO_TICKS(10));
  }

  if (statusLine.indexOf("101") < 0) {
    Serial.printf("[Tunnel] WS Upgrade rejected: %s\n", statusLine.c_str());
    cli.stop();
    return false;
  }

  // Drain remaining response headers until empty line
  while (millis() - start < 8000UL) {
    if (cli.available()) {
      String line = cli.readStringUntil('\n');
      line.trim();
      if (line.length() == 0) break;
    } else {
      vTaskDelay(pdMS_TO_TICKS(5));
    }
  }

  Serial.printf("[Tunnel] WSS Uplink ESTABLISHED to %s!\n", host);
  return true;
}

// Simple JSON string/uint extraction for Bridge -> ESP32 RPC commands
bool extractJsonStr(const String& json, const char* key, String& out) {
  String needle = String("\"") + key + "\"";
  int p = json.indexOf(needle);
  if (p < 0) return false;
  p = json.indexOf(':', p + needle.length());
  if (p < 0) return false;
  ++p;
  while (p < static_cast<int>(json.length()) && (json[p] == ' ' || json[p] == '\t')) ++p;
  if (p >= static_cast<int>(json.length()) || json[p] != '"') return false;
  ++p;
  out = "";
  while (p < static_cast<int>(json.length())) {
    char c = json[p++];
    if (c == '\\' && p < static_cast<int>(json.length())) {
      char n = json[p++];
      if (n == '"' || n == '\\' || n == '/') out += n;
      else if (n == 'n') out += '\n';
      else if (n == 'r') out += '\r';
      else if (n == 't') out += '\t';
      else out += n;
    } else if (c == '"') {
      return true;
    } else {
      out += c;
    }
  }
  return false;
}

bool extractJsonUint(const String& json, const char* key, uint32_t& out) {
  String needle = String("\"") + key + "\"";
  int p = json.indexOf(needle);
  if (p < 0) return false;
  p = json.indexOf(':', p + needle.length());
  if (p < 0) return false;
  ++p;
  while (p < static_cast<int>(json.length()) && (json[p] == ' ' || json[p] == '\t')) ++p;
  if (p >= static_cast<int>(json.length())) return false;
  char* endPtr = nullptr;
  unsigned long val = strtoul(json.c_str() + p, &endPtr, 10);
  if (endPtr == json.c_str() + p) return false;
  out = static_cast<uint32_t>(val);
  return true;
}

// Send one RPC response chunk over WSS: [0x02][4B reqId][2B status][1B isFinal][1B ctLen][ct][body]
bool sendRpcChunk(WiFiClient& cli, uint32_t reqId, uint16_t statusCode, bool isFinal,
                  const String& contentType, const uint8_t* body, size_t bodyLen) {
  const uint8_t ctLen = static_cast<uint8_t>(min(static_cast<size_t>(120), contentType.length()));
  const size_t total = 1 + 4 + 2 + 1 + 1 + ctLen + bodyLen;

  uint8_t* pkt = static_cast<uint8_t*>(
      psramFound() ? heap_caps_malloc(total, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) : malloc(total));
  if (!pkt) pkt = static_cast<uint8_t*>(malloc(total));
  if (!pkt) return false;

  size_t o = 0;
  pkt[o++] = FRAME_TYPE_RPC_RESP;
  pkt[o++] = static_cast<uint8_t>((reqId >> 24) & 0xFF);
  pkt[o++] = static_cast<uint8_t>((reqId >> 16) & 0xFF);
  pkt[o++] = static_cast<uint8_t>((reqId >> 8) & 0xFF);
  pkt[o++] = static_cast<uint8_t>(reqId & 0xFF);
  pkt[o++] = static_cast<uint8_t>((statusCode >> 8) & 0xFF);
  pkt[o++] = static_cast<uint8_t>(statusCode & 0xFF);
  pkt[o++] = isFinal ? 1 : 0;
  pkt[o++] = ctLen;
  if (ctLen > 0) {
    memcpy(pkt + o, contentType.c_str(), ctLen);
    o += ctLen;
  }
  if (bodyLen > 0 && body != nullptr) {
    memcpy(pkt + o, body, bodyLen);
  }

  bool ok = wsSendFrame(cli, 0x02, pkt, total);
  free(pkt);
  return ok;
}

// Execute Bridge RPC locally against ESP32's own Port 80 HTTP server via lwIP local interface!
bool executeLocalRpcAndReply(WiFiClient& wsCli, uint32_t reqId, const String& method,
                             const String& path, const String& body) {
  WiFiClient local;
  local.setTimeout(5000);
  IPAddress loopbackIp(127, 0, 0, 1);
  if (!local.connect(loopbackIp, HTTP_API_PORT)) {
    IPAddress localIp = WiFi.localIP();
    if (!local.connect(localIp, HTTP_API_PORT)) {
      const char* err = "{\"ok\":false,\"error\":\"Local loopback HTTP connect failed\"}";
      return sendRpcChunk(wsCli, reqId, 502, true, "application/json",
                          reinterpret_cast<const uint8_t*>(err), strlen(err));
    }
  }

  String httpReq = method + " " + path + " HTTP/1.1\r\n";
  httpReq += "Host: 127.0.0.1\r\n";
  httpReq += "X-Pair-Token: " PAIR_TOKEN "\r\n";
  httpReq += "Connection: close\r\n";
  if (body.length() > 0) {
    httpReq += "Content-Type: application/json\r\n";
    httpReq += "Content-Length: " + String(body.length()) + "\r\n";
  }
  httpReq += "\r\n";
  local.print(httpReq);
  if (body.length() > 0) {
    local.write(reinterpret_cast<const uint8_t*>(body.c_str()), body.length());
  }

  // Parse HTTP response status line & headers cleanly until "\r\n\r\n"
  uint16_t statusCode = 200;
  String contentType = "application/json";
  bool isChunked = false;
  int contentLength = -1;

  String rawHdrs;
  rawHdrs.reserve(512);
  uint32_t waitStart = millis();
  while ((local.connected() || local.available()) && (millis() - waitStart < 35000UL)) {
    int a = local.available();
    if (a > 0) {
      int ch = local.read();
      if (ch >= 0) {
        rawHdrs += static_cast<char>(ch);
        if (rawHdrs.endsWith("\r\n\r\n") || rawHdrs.endsWith("\n\n")) {
          break;
        }
        if (rawHdrs.length() > 4096) break;
      }
    } else {
      vTaskDelay(pdMS_TO_TICKS(2));
    }
  }

  int lineStart = 0;
  bool firstLine = true;
  while (lineStart < static_cast<int>(rawHdrs.length())) {
    int nl = rawHdrs.indexOf('\n', lineStart);
    if (nl < 0) nl = rawHdrs.length();
    String hdr = rawHdrs.substring(lineStart, nl);
    lineStart = nl + 1;
    hdr.trim();
    if (hdr.length() == 0) continue;
    if (firstLine) {
      firstLine = false;
      int sp1 = hdr.indexOf(' ');
      if (sp1 > 0) {
        statusCode = static_cast<uint16_t>(hdr.substring(sp1 + 1).toInt());
        if (statusCode == 0) statusCode = 200;
      }
      continue;
    }
    String lower = hdr;
    lower.toLowerCase();
    if (lower.startsWith("content-type:")) {
      contentType = hdr.substring(13);
      contentType.trim();
    } else if (lower.startsWith("content-length:")) {
      contentLength = hdr.substring(15).toInt();
    } else if (lower.startsWith("transfer-encoding:") && lower.indexOf("chunked") >= 0) {
      isChunked = true;
    }
  }

  uint8_t* chunkBuf = static_cast<uint8_t*>(malloc(kRpcChunkMaxBytes));
  if (!chunkBuf) {
    local.stop();
    const char* err = "{\"ok\":false,\"error\":\"OOM in tunnel RPC\"}";
    return sendRpcChunk(wsCli, reqId, 500, true, "application/json",
                        reinterpret_cast<const uint8_t*>(err), strlen(err));
  }

  bool ok = true;
  if (isChunked) {
    // Decode HTTP/1.1 chunked encoding cleanly before sending over WS
    while (local.connected() || local.available()) {
      String sizeLine = local.readStringUntil('\n');
      sizeLine.trim();
      if (sizeLine.length() == 0) continue;
      size_t chunkSize = static_cast<size_t>(strtoul(sizeLine.c_str(), nullptr, 16));
      if (chunkSize == 0) break;
      size_t rem = chunkSize;
      while (rem > 0) {
        size_t want = min(rem, static_cast<size_t>(kRpcChunkMaxBytes));
        size_t got = 0;
        uint32_t t0 = millis();
        while (got < want && (millis() - t0 < 10000UL)) {
          int a = local.available();
          if (a > 0) {
            int r = local.read(chunkBuf + got, min(static_cast<size_t>(a), want - got));
            if (r > 0) { got += static_cast<size_t>(r); t0 = millis(); continue; }
          } else if (!local.connected()) {
            break;
          }
          vTaskDelay(pdMS_TO_TICKS(2));
        }
        if (got > 0) {
          ok = sendRpcChunk(wsCli, reqId, statusCode, false, contentType, chunkBuf, got);
          if (!ok) break;
        }
        rem -= got;
        if (got == 0) break;
      }
      if (!ok) break;
      // Consume trailing CRLF after chunk
      local.readStringUntil('\n');
    }
    if (ok) {
      ok = sendRpcChunk(wsCli, reqId, statusCode, true, contentType, nullptr, 0);
    }
  } else {
    size_t totalRead = 0;
    while (local.connected() || local.available()) {
      int a = local.available();
      if (a > 0) {
        size_t want = min(static_cast<size_t>(a), static_cast<size_t>(kRpcChunkMaxBytes));
        int r = local.read(chunkBuf, want);
        if (r > 0) {
          totalRead += static_cast<size_t>(r);
          bool done = (contentLength >= 0 && static_cast<int>(totalRead) >= contentLength);
          ok = sendRpcChunk(wsCli, reqId, statusCode, done, contentType, chunkBuf, static_cast<size_t>(r));
          if (!ok || done) break;
          continue;
        }
      }
      if (!local.connected()) break;
      vTaskDelay(pdMS_TO_TICKS(2));
    }
    if (ok && (contentLength < 0 || static_cast<int>(totalRead) < contentLength || totalRead == 0)) {
      ok = sendRpcChunk(wsCli, reqId, statusCode, true, contentType, nullptr, 0);
    }
  }

  free(chunkBuf);
  local.stop();
  return ok;
}

// Read & dispatch ONE incoming WebSocket frame from Bridge (non-blocking check)
bool pollIncomingWsFrame(WiFiClient& cli, bool& gotFrame) {
  gotFrame = false;
  if (cli.available() < 2) return true;

  uint8_t h2[2];
  if (!readExact(cli, h2, 2, 2000)) return false;
  gotFrame = true;

  const uint8_t opcode = h2[0] & 0x0F;
  const bool masked = (h2[1] & 0x80) != 0;
  uint64_t payloadLen = h2[1] & 0x7F;

  if (payloadLen == 126) {
    uint8_t ext[2];
    if (!readExact(cli, ext, 2, 2000)) return false;
    payloadLen = (static_cast<uint64_t>(ext[0]) << 8) | ext[1];
  } else if (payloadLen == 127) {
    uint8_t ext[8];
    if (!readExact(cli, ext, 8, 2000)) return false;
    payloadLen = 0;
    for (int i = 0; i < 8; ++i) payloadLen = (payloadLen << 8) | ext[i];
  }

  uint8_t maskKey[4] = {0};
  if (masked && !readExact(cli, maskKey, 4, 2000)) return false;

  if (payloadLen > 65536ULL) {
    Serial.printf("[Tunnel] Oversized incoming WS frame: %llu\n",
                  static_cast<unsigned long long>(payloadLen));
    return false;
  }

  uint8_t* payload = nullptr;
  if (payloadLen > 0) {
    payload = static_cast<uint8_t*>(malloc(static_cast<size_t>(payloadLen) + 1));
    if (!payload) return false;
    if (!readExact(cli, payload, static_cast<size_t>(payloadLen), 4000)) {
      free(payload);
      return false;
    }
    if (masked) {
      for (size_t i = 0; i < payloadLen; ++i) payload[i] ^= maskKey[i & 3];
    }
    payload[payloadLen] = '\0';
  }

  bool keepAlive = true;

  if (opcode == 0x08) {
    // Close
    keepAlive = false;
  } else if (opcode == 0x09) {
    // Ping -> Pong
    wsSendFrame(cli, 0x0A, payload, static_cast<size_t>(payloadLen));
  } else if (opcode == 0x02 && payload != nullptr && payloadLen > 1) {
    // Binary: 0x03 = HW-508 PCM audio chunk
    if (payload[0] == FRAME_TYPE_AUDIO_PCM) {
      audioPushPcm(payload + 1, static_cast<size_t>(payloadLen - 1));
    }
  } else if (opcode == 0x01 && payload != nullptr) {
    String msg(reinterpret_cast<const char*>(payload));
    String type;
    extractJsonStr(msg, "t", type);

    if (type == "stream") {
      bool on = (msg.indexOf("\"on\":true") >= 0 || msg.indexOf("\"on\": true") >= 0);
      s_streamWanted.store(on, std::memory_order_release);
      Serial.printf("[Tunnel] Live stream %s\n", on ? "STARTED" : "STOPPED");
    } else if (type == "audio_stop") {
      audioStop();
    } else if (type == "req") {
      uint32_t reqId = 0;
      String method = "GET";
      String path = "/api/status";
      String body = "";
      extractJsonUint(msg, "id", reqId);
      extractJsonStr(msg, "method", method);
      extractJsonStr(msg, "path", path);
      extractJsonStr(msg, "body", body);
      keepAlive = executeLocalRpcAndReply(cli, reqId, method, path, body);
    }
  }

  if (payload) free(payload);
  return keepAlive;
}

bool sendHello(WiFiClient& cli) {
  AppState snap;
  WITH_STATE_LOCK({ snap = g_state; });

  String hello;
  hello.reserve(256);
  hello += "{\"t\":\"hello\",\"device_id\":\"";
  hello += snap.device_id;
  hello += "\",\"mac\":\"";
  hello += snap.mac;
  hello += "\",\"ip\":\"";
  hello += snap.wifi.ip;
  hello += "\",\"ssid\":\"";
  hello += snap.wifi.ssid;
  hello += "\",\"bssid\":\"";
  hello += snap.wifi.bssid;
  hello += "\",\"rssi\":";
  hello += String(static_cast<int>(snap.wifi.rssi));
  hello += ",\"firmware\":\"" FW_VERSION "\"}";
  return wsSendText(cli, hello);
}

void pollUdpTurbo() {
  if (!s_udpBegun) {
    s_udpBegun = s_videoUdp.begin(0);
    s_relayIp.fromString(RELAY_HOST);
  }
  if (!s_udpBegun) return;

  const uint32_t now = millis();
  if (now - s_lastUdpHelloMs >= 3000UL) {
    s_lastUdpHelloMs = now;
    if (s_videoUdp.beginPacket(s_relayIp, kUdpVideoPort)) {
      s_videoUdp.write(reinterpret_cast<const uint8_t*>("E3HI"), 4);
      s_videoUdp.write(reinterpret_cast<const uint8_t*>(PAIR_TOKEN), strlen(PAIR_TOKEN));
      s_videoUdp.endPacket();
    }
  }

  int pktLen = s_videoUdp.parsePacket();
  while (pktLen > 0) {
    uint8_t ack[8] = {0};
    int r = s_videoUdp.read(ack, sizeof(ack));
    if (r >= 4 && ack[0] == 'E' && ack[1] == '3' && ack[2] == 'O' && ack[3] == 'K') {
      if (!s_udpReady) {
        Serial.println("[Tunnel-UDP] Turbo UDP 8788 ACK received — switching video to UDP Turbo!");
      }
      s_udpReady = true;
      s_lastUdpAckMs = now;
    }
    pktLen = s_videoUdp.parsePacket();
  }

  if (s_udpReady && (now - s_lastUdpAckMs > 12000UL)) {
    s_udpReady = false;
    Serial.println("[Tunnel-UDP] ACK expired — falling back to TCP WS");
  }
}

bool sendFrameUdpTurbo(const uint8_t* jpeg, size_t len) {
  if (!s_udpReady || !s_udpBegun || len == 0) return false;
  const size_t totalChunks = (len + kUdpChunkPayload - 1) / kUdpChunkPayload;
  if (totalChunks == 0 || totalChunks > 64) return false;

  const uint32_t fid = s_udpFrameId++;
  uint8_t pkt[12 + kUdpChunkPayload];
  pkt[0] = 'E'; pkt[1] = '3'; pkt[2] = 'V'; pkt[3] = 'F';
  pkt[4] = static_cast<uint8_t>((fid >> 24) & 0xFF);
  pkt[5] = static_cast<uint8_t>((fid >> 16) & 0xFF);
  pkt[6] = static_cast<uint8_t>((fid >> 8) & 0xFF);
  pkt[7] = static_cast<uint8_t>(fid & 0xFF);
  pkt[9] = static_cast<uint8_t>(totalChunks);
  pkt[10] = 0x9A;
  pkt[11] = 0x4E;

  size_t off = 0;
  for (size_t idx = 0; idx < totalChunks; ++idx) {
    const size_t n = min(kUdpChunkPayload, len - off);
    pkt[8] = static_cast<uint8_t>(idx);
    memcpy(pkt + 12, jpeg + off, n);
    if (s_videoUdp.beginPacket(s_relayIp, kUdpVideoPort)) {
      s_videoUdp.write(pkt, 12 + n);
      s_videoUdp.endPacket();
    }
    off += n;
    delayMicroseconds(450);  // Gentle pacing so Wi-Fi TX ring never drops packets
  }
  return true;
}

void tunnelTaskFn(void* /*arg*/) {
  s_cli = new WiFiClient();
  uint32_t lastFrameSeq = 0;
  uint8_t* frameBuf = nullptr;
  size_t frameLen = 0;

  snprintf(s_tunnelHost, sizeof(s_tunnelHost), "%s", RELAY_HOST);
  uint8_t consecutiveConnectFails = 0;

  while (true) {
    if (!wifiIsConnected()) {
      if (s_connected.load()) {
        s_connected.store(false);
        s_streamWanted.store(false);
        s_cli->stop();
      }
      consecutiveConnectFails = 0;
      vTaskDelay(pdMS_TO_TICKS(500));
      continue;
    }

    // 1. Connect outbound WS uplink directly to permanent Yandex Cloud Relay (2KB RAM, <30ms!)
    if (!connectWssUplink(*s_cli, s_tunnelHost)) {
      if (++consecutiveConnectFails >= 8) {
        consecutiveConnectFails = 0;
        wifiForceReconnect();
      }
      vTaskDelay(pdMS_TO_TICKS(2500));
      continue;
    }
    consecutiveConnectFails = 0;

    s_connected.store(true);
    s_streamWanted.store(false);
    uint32_t lastHbMs = millis();
    uint32_t lastServerRxMs = millis();
    if (!sendHello(*s_cli)) {
      s_connected.store(false);
      s_cli->stop();
      vTaskDelay(pdMS_TO_TICKS(1500));
      continue;
    }

    // 2. Active bidirectional tunnel loop with 16s RX liveness watchdog (defeats school NAT 30m silent drops!)
    while (wifiIsConnected() && s_cli->connected()) {
      pollUdpTurbo();

      bool ok = true;
      int burst = 0;
      while (s_cli->available() >= 2 && burst++ < 8) {
        bool gotFrame = false;
        if (!pollIncomingWsFrame(*s_cli, gotFrame)) {
          ok = false;
          break;
        }
        if (gotFrame) {
          lastServerRxMs = millis();
        }
      }
      if (!ok) break;

      if (s_streamWanted.load(std::memory_order_acquire) && cameraIsReady()) {
        uint32_t seq = 0;
        if (cameraCopyLatestFrame(&frameBuf, &frameLen, &seq, lastFrameSeq, 8)) {
          if (frameBuf != nullptr && frameLen > 4) {
            lastFrameSeq = seq;
            if (s_udpReady) {
              sendFrameUdpTurbo(frameBuf, frameLen);
            } else if (!wsSendBinaryWithPrefix(*s_cli, FRAME_TYPE_JPEG, frameBuf, frameLen)) {
              free(frameBuf);
              frameBuf = nullptr;
              break;
            }
          }
          if (frameBuf) {
            free(frameBuf);
            frameBuf = nullptr;
          }
        }
      } else {
        vTaskDelay(pdMS_TO_TICKS(8));
      }

      const uint32_t nowMs = millis();
      if (nowMs - lastHbMs >= kHeartbeatIntervalMs) {
        lastHbMs = nowMs;
        if (!sendHello(*s_cli)) {
          break;
        }
      }

      // If school NAT router silently expired our TCP session, force clean reconnect after 16s silence
      if (nowMs - lastServerRxMs >= 16000UL) {
        Serial.println("[Tunnel] Server ACK timeout (16s) — resetting half-open NAT socket");
        break;
      }
    }

    Serial.println("[Tunnel] WS Uplink closed — reconnecting...");
    s_connected.store(false);
    s_streamWanted.store(false);
    s_cli->stop();
    vTaskDelay(pdMS_TO_TICKS(1500));
  }
}

}  // namespace

void tunnelClientInit() {
  s_connected.store(false);
  s_streamWanted.store(false);
}

void tunnelClientStartTask() {
  if (s_tunnelTask != nullptr) return;
  // Pin to Core 1 (away from Wi-Fi/lwIP on Core 0) with priority 3 so frame sending never starves
  xTaskCreatePinnedToCore(tunnelTaskFn, "tunnel_wss", 12288, nullptr, 3, &s_tunnelTask, 1);
}

bool tunnelClientIsConnected() {
  return s_connected.load(std::memory_order_acquire);
}

String tunnelClientGetHost() {
  return String(s_tunnelHost);
}

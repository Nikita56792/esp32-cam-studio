#include "wifi_manager.h"

#include <ESPmDNS.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <atomic>
#include <esp_wifi.h>
#include <stdio.h>
#include <string.h>

namespace {

// ============================================================================
// Timing & Protocol Constants
// ============================================================================
constexpr uint32_t kRescueActivationMs   = 45000UL;  // Activate Rescue AP after 45s offline
constexpr uint32_t kRescueScanIntervalMs = 30000UL;  // Rescan "School" every 30s in Rescue AP
constexpr uint32_t kScanTimeoutMs        = 12000UL;  // Guard against stalled async scan
constexpr uint32_t kFastRetryDelayMs     = 1500UL;   // Swift rescan after disconnect/fail
constexpr uint32_t kEmptyScanRetryMs     = 3000UL;   // Retry delay when SSID not seen
constexpr uint32_t kSerialBeaconMs       = 10000UL;  // Print [ESP32CAM_NET] every 10s
constexpr uint16_t kDefaultBridgePort    = 8787;
constexpr uint8_t  kMaxUdpPacketsPerTick = 4;

// Exact token hint suffix for UDP discovery JSON announcement
constexpr const char* kUdpTokenHint = "9a4e2c7b";

// NVS keys inside NVS_NAMESPACE ("esp32cam")
constexpr const char* kNvsKeyBridgeHost = "bridge_host";
constexpr const char* kNvsKeyBridgePort = "bridge_port";
constexpr const char* kNvsKeyPaired     = "paired";

// ============================================================================
// State Machine Types & Module-Private State
// ============================================================================
enum WifiMgrPhase : uint8_t {
  WIFI_PHASE_IDLE = 0,
  WIFI_PHASE_SCANNING,
  WIFI_PHASE_CONNECTING,
  WIFI_PHASE_CONNECTED,
};

std::atomic<WifiMgrPhase> s_phase{WIFI_PHASE_IDLE};
bool s_initialized = false;
std::atomic<bool> s_rescueApActive{false};
std::atomic<bool> s_pendingUdpAnnounce{false};
bool s_mdnsActive = false;
bool s_udpActive = false;
bool s_everConnected = false;

uint32_t s_disconnectedSinceMs = 0;
uint32_t s_phaseStartedMs = 0;
uint32_t s_nextActionMs = 0;
uint32_t s_lastRssiPollMs = 0;
uint32_t s_lastUdpBeaconMs = 0;
uint32_t s_lastSerialBeaconMs = 0;

// Strongest-BSSID candidate & anti-flapping state
uint8_t s_targetBssid[6] = {0};
bool s_hasTargetBssid = false;
int32_t s_targetChannel = 0;

uint8_t s_lastFailedBssid[6] = {0};
bool s_hasFailedBssid = false;
uint8_t s_emptyScanCount = 0;

// Cached identity & pairing info (mirrored into g_state.wifi)
char s_macStr[24] = TARGET_MAC;
char s_bridgeHost[64] = "";
uint16_t s_bridgePort = kDefaultBridgePort;
bool s_paired = false;

// Event flags set from sys_evt task (kept minimal & ISR/event-task safe)
volatile bool s_evtGotIp = false;
volatile bool s_evtDisconnected = false;
volatile bool s_evtLostIp = false;
volatile uint8_t s_evtDisconnectReason = 0;

WiFiUDP s_udp;

// ============================================================================
// Helper Utilities
// ============================================================================
void formatBssid(const uint8_t* bssid, char* out, size_t outSize) {
  if (bssid == nullptr || outSize < 18) {
    if (outSize > 0) {
      out[0] = '\0';
    }
    return;
  }
  snprintf(out, outSize, "%02X:%02X:%02X:%02X:%02X:%02X",
           bssid[0], bssid[1], bssid[2], bssid[3], bssid[4], bssid[5]);
}

bool bssidEquals(const uint8_t* a, const uint8_t* b) {
  return memcmp(a, b, 6) == 0;
}

void applyMaxPerfRadioSettings() {
  // 15 dBm avoids RF PA droop & distortion on USB-powered ESP32-CAM boards
  // during 4-way handshake while maintaining strong throughput.
  WiFi.setTxPower(WIFI_POWER_15dBm);
}

void applyConnectedNoSleep() {
  // Only disable Wi-Fi modem sleep AFTER association & IP acquisition;
  // boost TX power to 19.5 dBm once connected for maximum uplink video speed!
  WiFi.setSleep(WIFI_PS_NONE);
  esp_wifi_set_ps(WIFI_PS_NONE);
  WiFi.setTxPower(WIFI_POWER_19_5dBm);
  esp_wifi_set_protocol(WIFI_IF_STA, WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G | WIFI_PROTOCOL_11N);
}

void refreshHardwareMac() {
  String mac = WiFi.macAddress();
  mac.toUpperCase();
  if (mac.length() >= 17 && mac != "00:00:00:00:00:00") {
    snprintf(s_macStr, sizeof(s_macStr), "%s", mac.c_str());
  } else {
    snprintf(s_macStr, sizeof(s_macStr), "%s", TARGET_MAC);
  }
  WITH_STATE_LOCK({
    snprintf(g_state.mac, sizeof(g_state.mac), "%s", s_macStr);
    snprintf(g_state.wifi.mac, sizeof(g_state.wifi.mac), "%s", s_macStr);
    snprintf(g_state.wifi.hostname, sizeof(g_state.wifi.hostname), "%s", DEVICE_HOSTNAME);
  });
}

void loadBridgeHostFromNvs() {
  char loadedHost[64] = "";
  uint16_t loadedPort = kDefaultBridgePort;
  bool loadedPaired = false;

  Preferences prefs;
  if (prefs.begin(NVS_NAMESPACE, true)) {
    String host = prefs.getString(kNvsKeyBridgeHost, "");
    host.trim();
    uint16_t port = prefs.getUShort(kNvsKeyBridgePort, kDefaultBridgePort);
    bool paired = prefs.getBool(kNvsKeyPaired, host.length() > 0);
    prefs.end();

    if (port == 0) {
      port = kDefaultBridgePort;
    }
    snprintf(loadedHost, sizeof(loadedHost), "%s", host.c_str());
    loadedPort = port;
    loadedPaired = paired && (host.length() > 0);
  }

  WITH_STATE_LOCK({
    snprintf(s_bridgeHost, sizeof(s_bridgeHost), "%s", loadedHost);
    s_bridgePort = loadedPort;
    s_paired = loadedPaired;
    snprintf(g_state.wifi.bridge_host, sizeof(g_state.wifi.bridge_host), "%s", s_bridgeHost);
    g_state.wifi.bridge_port = s_bridgePort;
    g_state.wifi.paired = s_paired;
  });
}

// ============================================================================
// Wi-Fi Event Callback (runs on esp_event task — only set atomic flags!)
// ============================================================================
void onWiFiEvent(arduino_event_id_t event, arduino_event_info_t info) {
  switch (event) {
    case ARDUINO_EVENT_WIFI_STA_GOT_IP:
      s_evtGotIp = true;
      s_evtDisconnected = false;
      s_evtLostIp = false;
      break;

    case ARDUINO_EVENT_WIFI_STA_LOST_IP:
      s_evtLostIp = true;
      break;

    case ARDUINO_EVENT_WIFI_STA_DISCONNECTED:
      s_evtDisconnectReason = info.wifi_sta_disconnected.reason;
      s_evtDisconnected = true;
      break;

    default:
      break;
  }
}

// ============================================================================
// mDNS & UDP Socket Lifecycle
// ============================================================================
void startOrRestartMdns() {
  if (s_mdnsActive) {
    MDNS.end();
    s_mdnsActive = false;
  }

  if (MDNS.begin(DEVICE_HOSTNAME)) {
    MDNS.setInstanceName(DEVICE_ID);
    MDNS.addService("http", "tcp", HTTP_API_PORT);
    MDNS.addServiceTxt("http", "tcp", "device_id", DEVICE_ID);
    MDNS.addServiceTxt("http", "tcp", "mac", static_cast<const char*>(s_macStr));
    MDNS.addServiceTxt("http", "tcp", "stream_port", String(HTTP_STREAM_PORT).c_str());
    MDNS.addServiceTxt("http", "tcp", "token_hint", kUdpTokenHint);
    s_mdnsActive = true;
    Serial.printf("[WiFi] mDNS started: http://%s.local (device_id=%s)\n",
                  DEVICE_HOSTNAME, DEVICE_ID);
  } else {
    Serial.println("[WiFi] WARN: MDNS.begin() failed");
  }
}

void ensureUdpStarted() {
  if (s_udpActive) {
    return;
  }
  if (s_udp.begin(UDP_BEACON_PORT)) {
    s_udpActive = true;
    Serial.printf("[WiFi] UDP discovery listening on port %u\n",
                  static_cast<unsigned>(UDP_BEACON_PORT));
  } else {
    Serial.printf("[WiFi] WARN: UDP begin(%u) failed\n",
                  static_cast<unsigned>(UDP_BEACON_PORT));
  }
}

void stopUdpSocket() {
  if (s_udpActive) {
    s_udp.stop();
    s_udpActive = false;
  }
}

// ============================================================================
// Telemetry & Announcement Builders
// ============================================================================
void updateWifiTelemetry() {
  bool staConnected = (s_phase == WIFI_PHASE_CONNECTED) && (WiFi.status() == WL_CONNECTED);

  char ipBuf[24] = "0.0.0.0";
  char bssidBuf[24] = "";
  char ssidBuf[64] = WIFI_SSID;
  int8_t rssi = 0;
  uint8_t channel = 0;

  if (staConnected) {
    IPAddress ip = WiFi.localIP();
    snprintf(ipBuf, sizeof(ipBuf), "%u.%u.%u.%u", ip[0], ip[1], ip[2], ip[3]);

    String bssidStr = WiFi.BSSIDstr();
    bssidStr.toUpperCase();
    snprintf(bssidBuf, sizeof(bssidBuf), "%s", bssidStr.c_str());

    String curSsid = WiFi.SSID();
    if (curSsid.length() > 0) {
      snprintf(ssidBuf, sizeof(ssidBuf), "%s", curSsid.c_str());
    }

    rssi = WiFi.RSSI();
    int32_t ch = WiFi.channel();
    if (ch > 0 && ch <= 255) {
      channel = static_cast<uint8_t>(ch);
    }
  } else if (s_rescueApActive) {
    IPAddress apIp = WiFi.softAPIP();
    snprintf(ipBuf, sizeof(ipBuf), "%u.%u.%u.%u", apIp[0], apIp[1], apIp[2], apIp[3]);
    snprintf(ssidBuf, sizeof(ssidBuf), "%s", RESCUE_AP_SSID);
    rssi = 0;
    int32_t ch = WiFi.channel();
    if (ch > 0 && ch <= 255) {
      channel = static_cast<uint8_t>(ch);
    }
  }

  WITH_STATE_LOCK({
    g_state.wifi.connected = staConnected;
    g_state.wifi.rescue_ap = s_rescueApActive;
    snprintf(g_state.wifi.ssid, sizeof(g_state.wifi.ssid), "%s", ssidBuf);
    snprintf(g_state.wifi.ip, sizeof(g_state.wifi.ip), "%s", ipBuf);
    snprintf(g_state.wifi.bssid, sizeof(g_state.wifi.bssid), "%s", bssidBuf);
    snprintf(g_state.wifi.mac, sizeof(g_state.wifi.mac), "%s", s_macStr);
    snprintf(g_state.wifi.hostname, sizeof(g_state.wifi.hostname), "%s", DEVICE_HOSTNAME);
    g_state.wifi.rssi = rssi;
    g_state.wifi.channel = channel;
    snprintf(g_state.wifi.bridge_host, sizeof(g_state.wifi.bridge_host), "%s", s_bridgeHost);
    g_state.wifi.bridge_port = s_bridgePort;
    g_state.wifi.paired = s_paired;
  });
}

size_t buildAnnouncementJson(char* out, size_t outSize) {
  char ipBuf[24] = "0.0.0.0";
  char macBuf[24] = TARGET_MAC;
  int rssi = 0;

  WITH_STATE_LOCK({
    snprintf(ipBuf, sizeof(ipBuf), "%s", g_state.wifi.ip);
    snprintf(macBuf, sizeof(macBuf), "%s", g_state.wifi.mac);
    rssi = static_cast<int>(g_state.wifi.rssi);
  });

  int written = snprintf(
      out, outSize,
      "{\"device_id\":\"%s\",\"mac\":\"%s\",\"ip\":\"%s\",\"port\":%u,"
      "\"stream_port\":%u,\"rssi\":%d,\"token_hint\":\"%s\"}",
      DEVICE_ID, macBuf, ipBuf, static_cast<unsigned>(HTTP_API_PORT),
      static_cast<unsigned>(HTTP_STREAM_PORT), rssi, kUdpTokenHint);

  if (written < 0) {
    return 0;
  }
  return (static_cast<size_t>(written) >= outSize) ? (outSize - 1)
                                                   : static_cast<size_t>(written);
}

void sendUdpPacketTo(const IPAddress& destIp, uint16_t destPort,
                     const char* payload, size_t len) {
  if (!s_udpActive || len == 0) {
    return;
  }
  if (destIp == IPAddress(0, 0, 0, 0)) {
    return;
  }
  if (s_udp.beginPacket(destIp, destPort)) {
    s_udp.write(reinterpret_cast<const uint8_t*>(payload), len);
    s_udp.endPacket();
  }
}

void processIncomingUdpPackets() {
  if (!s_udpActive) {
    return;
  }

  for (uint8_t i = 0; i < kMaxUdpPacketsPerTick; ++i) {
    int packetSize = s_udp.parsePacket();
    if (packetSize <= 0) {
      break;
    }

    char rxBuf[256];
    int toRead = packetSize;
    if (toRead >= static_cast<int>(sizeof(rxBuf))) {
      toRead = static_cast<int>(sizeof(rxBuf)) - 1;
    }
    int bytesRead = s_udp.read(reinterpret_cast<uint8_t*>(rxBuf), toRead);
    if (bytesRead <= 0) {
      s_udp.clear();
      continue;
    }
    rxBuf[bytesRead] = '\0';

    // Drain any excess bytes from oversized datagrams
    if (packetSize > bytesRead) {
      s_udp.clear();
    }

    if (strstr(rxBuf, "DISCOVER_ESP32CAM") != nullptr) {
      IPAddress remoteIp = s_udp.remoteIP();
      uint16_t remotePort = s_udp.remotePort();
      if (remotePort == 0) {
        remotePort = UDP_BEACON_PORT;
      }

      char payload[256];
      size_t payloadLen = buildAnnouncementJson(payload, sizeof(payload));
      sendUdpPacketTo(remoteIp, remotePort, payload, payloadLen);
    }
  }
}

// ============================================================================
// Rescue SoftAP Management
// ============================================================================
void startRescueAp() {
  if (s_rescueApActive) {
    return;
  }

  Serial.printf("[WiFi] Offline >45s — starting Rescue SoftAP \"%s\" in WIFI_AP_STA mode\n",
                RESCUE_AP_SSID);

  WiFi.mode(WIFI_AP_STA);
  applyMaxPerfRadioSettings();

  if (WiFi.softAP(RESCUE_AP_SSID, RESCUE_AP_PASS)) {
    s_rescueApActive = true;
    applyMaxPerfRadioSettings();

    updateWifiTelemetry();
    ensureUdpStarted();
    startOrRestartMdns();

    wifiPrintSerialBeacon();
    s_lastSerialBeaconMs = millis();
    wifiSendUdpAnnouncement();
    s_lastUdpBeaconMs = millis();

    Serial.printf("[WiFi] Rescue SoftAP active: SSID=\"%s\" IP=%s (rescanning \"%s\" every 30s)\n",
                  RESCUE_AP_SSID, WiFi.softAPIP().toString().c_str(), WIFI_SSID);
  } else {
    Serial.println("[WiFi] ERROR: Failed to start Rescue SoftAP");
  }
}

void stopRescueAp() {
  if (!s_rescueApActive) {
    return;
  }

  Serial.println("[WiFi] Station connected — shutting down Rescue SoftAP immediately");
  // softAPdisconnect(true) disables AP interface cleanly without dropping STA!
  WiFi.softAPdisconnect(true);
  WiFi.enableAP(false);
  s_rescueApActive = false;

  applyMaxPerfRadioSettings();

  WITH_STATE_LOCK({
    g_state.wifi.rescue_ap = false;
  });
}

// ============================================================================
// Strongest-BSSID Async Scanner & Connector
// ============================================================================
void startAsyncScan(uint32_t now) {
  // Ensure STA is not mid-association so esp_wifi_scan_start() never returns ESP_ERR_WIFI_STATE
  if (WiFi.status() != WL_CONNECTED) {
    WiFi.disconnect(false);
  }
  WiFi.scanDelete();

  // Directed active scan specifically for WIFI_SSID ("School") with show_hidden=true
  // finds all 4-5 School BSSIDs (including strong -51 dBm ch 11 AP) in ~1.5s.
  int16_t ret = WiFi.scanNetworks(true, true, false, 200, 0, WIFI_SSID);
  if (ret == WIFI_SCAN_RUNNING) {
    s_phase = WIFI_PHASE_SCANNING;
    s_phaseStartedMs = now;
    Serial.printf("[WiFi] Scanning all BSSIDs for SSID \"%s\"...\n", WIFI_SSID);
  } else if (ret >= 0) {
    // Immediate completion edge case
    s_phase = WIFI_PHASE_SCANNING;
    s_phaseStartedMs = now;
  } else {
    Serial.printf("[WiFi] Async scan start failed (%d), retrying soon\n",
                  static_cast<int>(ret));
    s_phase = WIFI_PHASE_IDLE;
    s_nextActionMs = now + (s_rescueApActive ? kRescueScanIntervalMs : kFastRetryDelayMs);
  }
}

static uint8_t s_connectAttempt = 0;

void beginPinnedConnect(const uint8_t* bssid, int32_t channel, int32_t rssi, uint32_t now) {
  s_evtGotIp = false;
  s_evtDisconnected = false;
  s_evtLostIp = false;

  WiFi.setHostname(DEVICE_HOSTNAME);
  applyMaxPerfRadioSettings();

  // Configure ESP-IDF STA directly with pmf_cfg disabled to avoid 4-way handshake
  // rejections (reason 15/36) on enterprise/school WPA2-Personal controllers.
  wifi_config_t wc = {};
  strncpy(reinterpret_cast<char*>(wc.sta.ssid), WIFI_SSID, sizeof(wc.sta.ssid) - 1);
  strncpy(reinterpret_cast<char*>(wc.sta.password), WIFI_PASS, sizeof(wc.sta.password) - 1);
  wc.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
  wc.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
  wc.sta.threshold.authmode = WIFI_AUTH_WPA_PSK;
  wc.sta.pmf_cfg.capable = false;
  wc.sta.pmf_cfg.required = false;

  // Prefer pinned strongest BSSID first when we found a strong AP (e.g. -51 dBm ch 11),
  // falling back to unpinned on alternating retries.
  bool useUnpinned = (bssid == nullptr) || (channel <= 0) || (s_connectAttempt % 2 == 1);
  s_connectAttempt++;

  if (!useUnpinned) {
    memcpy(s_targetBssid, bssid, 6);
    s_hasTargetBssid = true;
    s_targetChannel = channel;
    wc.sta.bssid_set = true;
    memcpy(wc.sta.bssid, s_targetBssid, 6);
    wc.sta.channel = static_cast<uint8_t>(channel);

    char bssidStr[24];
    formatBssid(bssid, bssidStr, sizeof(bssidStr));
    Serial.printf("[WiFi] Connecting to \"%s\" pinned BSSID=%s ch=%ld RSSI=%ld dBm (PMF=off)\n",
                  WIFI_SSID, bssidStr, static_cast<long>(channel), static_cast<long>(rssi));
  } else {
    s_hasTargetBssid = false;
    s_targetChannel = 0;
    wc.sta.bssid_set = false;
    wc.sta.channel = 0;
    Serial.printf("[WiFi] Connecting to \"%s\" (auto strongest AP, PMF=off, attempt #%u)\n",
                  WIFI_SSID, static_cast<unsigned>(s_connectAttempt));
  }

  esp_wifi_set_config(WIFI_IF_STA, &wc);
  esp_wifi_connect();

  s_phase = WIFI_PHASE_CONNECTING;
  s_phaseStartedMs = now;
}

void handleScanComplete(int16_t count, uint32_t now) {
  int bestIdx = -1;
  int32_t bestRssi = -1000;
  int bestAltIdx = -1;
  int32_t bestAltRssi = -1000;
  int matchCount = 0;

  for (int i = 0; i < count; ++i) {
    if (WiFi.SSID(i) != WIFI_SSID) {
      continue;
    }
    ++matchCount;
    int32_t rssi = WiFi.RSSI(i);
    uint8_t* bssid = WiFi.BSSID(i);
    Serial.printf("[WiFi]   AP #%d: BSSID=%s ch=%ld RSSI=%ld dBm auth=%d\n",
                  matchCount, WiFi.BSSIDstr(i).c_str(),
                  static_cast<long>(WiFi.channel(i)), static_cast<long>(rssi),
                  static_cast<int>(WiFi.encryptionType(i)));

    if (rssi > bestRssi) {
      bestRssi = rssi;
      bestIdx = i;
    }
    if (s_hasFailedBssid && bssid != nullptr && !bssidEquals(bssid, s_lastFailedBssid)) {
      if (rssi > bestAltRssi) {
        bestAltRssi = rssi;
        bestAltIdx = i;
      }
    }
  }

  if (bestIdx >= 0) {
    s_emptyScanCount = 0;

    // If the strongest AP just failed association and another reasonably strong AP exists,
    // rotate to that AP for this attempt so we don't get stuck on one overloaded school AP.
    int chosenIdx = bestIdx;
    if (s_hasFailedBssid && bestAltIdx >= 0 && bestAltRssi >= -86) {
      chosenIdx = bestAltIdx;
      s_hasFailedBssid = false;  // Clear after rotating once
    } else if (s_hasFailedBssid) {
      s_hasFailedBssid = false;
    }

    uint8_t chosenBssid[6] = {0};
    uint8_t* rawBssid = WiFi.BSSID(chosenIdx);
    bool haveBssid = (rawBssid != nullptr);
    if (haveBssid) {
      memcpy(chosenBssid, rawBssid, 6);
    }
    int32_t chosenChannel = WiFi.channel(chosenIdx);
    int32_t chosenRssi = WiFi.RSSI(chosenIdx);

    WiFi.scanDelete();

    Serial.printf("[WiFi] Found %d \"%s\" AP(s); selected strongest candidate (ch=%ld, RSSI=%ld dBm)\n",
                  matchCount, WIFI_SSID, static_cast<long>(chosenChannel),
                  static_cast<long>(chosenRssi));

    beginPinnedConnect(haveBssid ? chosenBssid : nullptr, chosenChannel, chosenRssi, now);
    return;
  }

  WiFi.scanDelete();
  ++s_emptyScanCount;
  Serial.printf("[WiFi] Scan complete: 0 APs found for \"%s\" (miss #%u)\n",
                WIFI_SSID, static_cast<unsigned>(s_emptyScanCount));

  // Every 3rd empty scan (when not in Rescue AP), try unpinned WiFi.begin() as fallback
  if (!s_rescueApActive && (s_emptyScanCount % 3 == 0)) {
    beginPinnedConnect(nullptr, 0, 0, now);
    return;
  }

  s_phase = WIFI_PHASE_IDLE;
  s_nextActionMs = now + (s_rescueApActive ? kRescueScanIntervalMs : kEmptyScanRetryMs);
}

void handleStaConnected(uint32_t now) {
  s_evtGotIp = false;
  s_evtDisconnected = false;
  s_evtLostIp = false;
  s_hasFailedBssid = false;
  s_emptyScanCount = 0;
  s_everConnected = true;

  // Shut down Rescue SoftAP immediately once "School" connects!
  if (s_rescueApActive) {
    stopRescueAp();
  }

  applyConnectedNoSleep();
  s_phase = WIFI_PHASE_CONNECTED;
  s_phaseStartedMs = now;

  updateWifiTelemetry();
  ensureUdpStarted();
  startOrRestartMdns();

  Serial.printf("[WiFi] Connected to \"%s\" IP=%s BSSID=%s ch=%u RSSI=%d dBm\n",
                WIFI_SSID, WiFi.localIP().toString().c_str(),
                WiFi.BSSIDstr().c_str(), static_cast<unsigned>(WiFi.channel()),
                static_cast<int>(WiFi.RSSI()));

  // Immediate serial beacon & UDP announcement for <1s Mac Bridge discovery
  wifiPrintSerialBeacon();
  s_lastSerialBeaconMs = now;

  wifiSendUdpAnnouncement();
  s_lastUdpBeaconMs = now;
  s_lastRssiPollMs = now;
}

void handleStaDisconnectFromConnected(uint32_t now, uint8_t reason) {
  s_evtDisconnected = false;
  s_evtLostIp = false;
  s_evtGotIp = false;

  s_disconnectedSinceMs = now;
  if (s_hasTargetBssid) {
    memcpy(s_lastFailedBssid, s_targetBssid, 6);
    s_hasFailedBssid = true;
  }

  WITH_STATE_LOCK({
    g_state.wifi.connected = false;
    g_state.wifi.rssi = 0;
    g_state.wifi.reconnects++;
  });

  Serial.printf("[WiFi] Disconnected from \"%s\" (reason=%u) — rescanning for strongest BSSID\n",
                WIFI_SSID, static_cast<unsigned>(reason));

  if (s_mdnsActive && !s_rescueApActive) {
    MDNS.end();
    s_mdnsActive = false;
  }
  if (!s_rescueApActive) {
    stopUdpSocket();
  }

  WiFi.disconnectAsync(false, false);
  updateWifiTelemetry();

  s_phase = WIFI_PHASE_IDLE;
  s_nextActionMs = now + 500UL;  // Swift rescan to hop to best BSSID
}

}  // namespace

// ============================================================================
// Public API Implementation
// ============================================================================
void wifiManagerInit() {
  if (s_initialized) {
    return;
  }
  s_initialized = true;

  const uint32_t now = millis();
  s_disconnectedSinceMs = now;
  s_phase = WIFI_PHASE_IDLE;
  s_nextActionMs = now;

  loadBridgeHostFromNvs();

  // Configure Arduino-ESP32 3.3.8 Wi-Fi stack for maximum reliability & throughput
  WiFi.persistent(false);
  WiFi.setAutoReconnect(false);  // Managed by our BSSID-aware state machine
  WiFi.setMinSecurity(WIFI_AUTH_WPA_PSK);
  WiFi.setScanMethod(WIFI_ALL_CHANNEL_SCAN);
  WiFi.setSortMethod(WIFI_CONNECT_AP_BY_SIGNAL);
  WiFi.setHostname(DEVICE_HOSTNAME);

  WiFi.onEvent(onWiFiEvent);

  WiFi.mode(WIFI_STA);
  WiFi.setHostname(DEVICE_HOSTNAME);
  applyMaxPerfRadioSettings();

  refreshHardwareMac();
  updateWifiTelemetry();

  Serial.printf("[WiFi] Initialized (hostname=%s, mac=%s, target_ssid=\"%s\", paired=%s)\n",
                DEVICE_HOSTNAME, s_macStr, WIFI_SSID,
                s_paired ? s_bridgeHost : "no");

  // Kick off the first non-blocking strongest-BSSID scan immediately
  startAsyncScan(now);
}

void wifiManagerTick() {
  if (!s_initialized) {
    return;
  }

  const uint32_t now = millis();

  // 1. Always service incoming UDP discovery queries when socket is active
  if (s_udpActive) {
    processIncomingUdpPackets();
  }

  // 2. Drive the non-blocking Wi-Fi state machine
  switch (s_phase) {
    case WIFI_PHASE_IDLE: {
      if (static_cast<int32_t>(now - s_nextActionMs) >= 0) {
        startAsyncScan(now);
      }
      break;
    }

    case WIFI_PHASE_SCANNING: {
      int16_t scanRes = WiFi.scanComplete();
      if (scanRes >= 0) {
        handleScanComplete(scanRes, now);
      } else if (scanRes == WIFI_SCAN_FAILED) {
        Serial.println("[WiFi] Async scan failed — scheduling retry");
        WiFi.scanDelete();
        s_phase = WIFI_PHASE_IDLE;
        s_nextActionMs = now + (s_rescueApActive ? kRescueScanIntervalMs : kFastRetryDelayMs);
      } else if (now - s_phaseStartedMs >= kScanTimeoutMs) {
        Serial.println("[WiFi] Async scan timed out — resetting scan");
        WiFi.scanDelete();
        s_phase = WIFI_PHASE_IDLE;
        s_nextActionMs = now + (s_rescueApActive ? kRescueScanIntervalMs : kFastRetryDelayMs);
      }
      break;
    }

    case WIFI_PHASE_CONNECTING: {
      bool ipReady = s_evtGotIp ||
                     (WiFi.status() == WL_CONNECTED && WiFi.localIP() != IPAddress(0, 0, 0, 0));
      if (ipReady) {
        handleStaConnected(now);
        break;
      }

      if (s_evtDisconnected) {
        uint8_t reason = s_evtDisconnectReason;
        s_evtDisconnected = false;
        Serial.printf("[WiFi] Connect attempt rejected/disconnected (reason=%u)\n",
                      static_cast<unsigned>(reason));

        if (s_hasTargetBssid) {
          memcpy(s_lastFailedBssid, s_targetBssid, 6);
          s_hasFailedBssid = true;
        }
        if (s_everConnected) {
          WITH_STATE_LOCK({ g_state.wifi.reconnects++; });
        }

        WiFi.disconnect(false);
        s_phase = WIFI_PHASE_IDLE;
        s_nextActionMs = now + (s_rescueApActive ? kRescueScanIntervalMs : kFastRetryDelayMs);
        break;
      }

      if (now - s_phaseStartedMs >= WIFI_CONNECT_TIMEOUT_MS) {
        Serial.println("[WiFi] Connect attempt timed out — will rescan strongest BSSID");
        if (s_hasTargetBssid) {
          memcpy(s_lastFailedBssid, s_targetBssid, 6);
          s_hasFailedBssid = true;
        }
        if (s_everConnected) {
          WITH_STATE_LOCK({ g_state.wifi.reconnects++; });
        }

        WiFi.disconnect(false);
        s_phase = WIFI_PHASE_IDLE;
        s_nextActionMs = now + (s_rescueApActive ? kRescueScanIntervalMs : kFastRetryDelayMs);
      }
      break;
    }

    case WIFI_PHASE_CONNECTED: {
      if (s_evtDisconnected || s_evtLostIp || WiFi.status() != WL_CONNECTED) {
        handleStaDisconnectFromConnected(now, s_evtDisconnectReason);
        break;
      }

      // Handle DHCP IP renewal cleanly if GOT_IP fires again while connected
      if (s_evtGotIp) {
        s_evtGotIp = false;
        updateWifiTelemetry();
        wifiPrintSerialBeacon();
        s_lastSerialBeaconMs = now;
        wifiSendUdpAnnouncement();
        s_lastUdpBeaconMs = now;
      }

      // Periodic RSSI / channel / BSSID telemetry update + weak-AP auto-roaming
      if (now - s_lastRssiPollMs >= WIFI_RSSI_POLL_MS) {
        s_lastRssiPollMs = now;
        updateWifiTelemetry();
        static uint8_t s_weakRssiStreak = 0;
        int8_t curRssi = WiFi.RSSI();
        // If stuck on a distant school AP (< -74 dBm), roam to the nearby strong AP (-51 dBm)!
        if (curRssi < -74 && curRssi != 0) {
          s_weakRssiStreak++;
          if (s_weakRssiStreak >= 4) {
            s_weakRssiStreak = 0;
            Serial.printf("[WiFi] Weak RSSI (%d dBm) sustained — roaming to stronger \"School\" AP\n",
                          static_cast<int>(curRssi));
            wifiForceReconnect();
            break;
          }
        } else {
          s_weakRssiStreak = 0;
        }
      }
      break;
    }
  }

  // 3. Rescue SoftAP watchdog: activate after >45s without STA connection
  if (s_phase != WIFI_PHASE_CONNECTED) {
    if (!s_rescueApActive && (now - s_disconnectedSinceMs >= kRescueActivationMs)) {
      startRescueAp();
    }
  }

  // 4. Periodic UDP Discovery Beacon (every 2s) & Serial Beacon (every 10s)
  //    Active whenever STA is connected OR Rescue SoftAP is running.
  if (s_phase == WIFI_PHASE_CONNECTED || s_rescueApActive) {
    ensureUdpStarted();

    if (s_pendingUdpAnnounce.exchange(false, std::memory_order_acq_rel) ||
        (now - s_lastUdpBeaconMs >= UDP_BEACON_INTERVAL_MS)) {
      s_lastUdpBeaconMs = now;
      wifiSendUdpAnnouncement();
    }

    if (now - s_lastSerialBeaconMs >= kSerialBeaconMs) {
      s_lastSerialBeaconMs = now;
      wifiPrintSerialBeacon();
    }
  }
}

bool wifiSaveBridgeHost(const String& host, uint16_t port) {
  String cleanHost = host;
  cleanHost.trim();
  uint16_t cleanPort = (port == 0) ? kDefaultBridgePort : port;
  bool isPaired = (cleanHost.length() > 0);

  Preferences prefs;
  if (!prefs.begin(NVS_NAMESPACE, false)) {
    Serial.println("[WiFi] ERROR: Failed to open NVS Preferences for bridge_host");
    return false;
  }

  prefs.putString(kNvsKeyBridgeHost, cleanHost);
  prefs.putUShort(kNvsKeyBridgePort, cleanPort);
  prefs.putBool(kNvsKeyPaired, isPaired);
  prefs.end();

  WITH_STATE_LOCK({
    snprintf(s_bridgeHost, sizeof(s_bridgeHost), "%s", cleanHost.c_str());
    s_bridgePort = cleanPort;
    s_paired = isPaired;
    snprintf(g_state.wifi.bridge_host, sizeof(g_state.wifi.bridge_host), "%s", s_bridgeHost);
    g_state.wifi.bridge_port = s_bridgePort;
    g_state.wifi.paired = s_paired;
  });

  Serial.printf("[WiFi] Saved paired bridge host in NVS: %s:%u (paired=%s)\n",
                cleanHost.length() > 0 ? cleanHost.c_str() : "<none>",
                static_cast<unsigned>(cleanPort),
                isPaired ? "true" : "false");

  // Schedule immediate UDP announcement on Core 1 (wifiManagerTick owns s_udp)
  if (s_phase.load(std::memory_order_acquire) == WIFI_PHASE_CONNECTED ||
      s_rescueApActive.load(std::memory_order_acquire)) {
    s_pendingUdpAnnounce.store(true, std::memory_order_release);
  }

  return true;
}

String wifiGetBridgeHost() {
  char hostBuf[64] = "";
  WITH_STATE_LOCK({
    snprintf(hostBuf, sizeof(hostBuf), "%s", s_bridgeHost);
  });
  return String(hostBuf);
}

uint16_t wifiGetBridgePort() {
  uint16_t port = kDefaultBridgePort;
  WITH_STATE_LOCK({ port = s_bridgePort; });
  return port;
}

bool wifiIsConnected() {
  return (s_phase.load(std::memory_order_acquire) == WIFI_PHASE_CONNECTED) &&
         (WiFi.status() == WL_CONNECTED);
}

bool wifiIsRescueApActive() {
  return s_rescueApActive.load(std::memory_order_acquire);
}

bool wifiIsPaired() {
  bool paired = false;
  WITH_STATE_LOCK({ paired = s_paired; });
  return paired;
}

String wifiGetIpString() {
  char ipBuf[24] = "0.0.0.0";
  WITH_STATE_LOCK({
    snprintf(ipBuf, sizeof(ipBuf), "%s", g_state.wifi.ip);
  });
  return String(ipBuf);
}

String wifiGetMacString() {
  return String(s_macStr);
}

void wifiForceReconnect() {
  const uint32_t now = millis();
  Serial.println("[WiFi] Force reconnect requested — rescanning strongest BSSID");
  s_hasFailedBssid = false;
  s_evtDisconnected = false;
  s_evtGotIp = false;
  s_evtLostIp = false;

  if (s_phase == WIFI_PHASE_CONNECTED) {
    s_disconnectedSinceMs = now;
    WITH_STATE_LOCK({
      g_state.wifi.connected = false;
      g_state.wifi.rssi = 0;
      g_state.wifi.reconnects++;
    });
  }

  WiFi.scanDelete();
  WiFi.disconnect(false);
  updateWifiTelemetry();

  s_phase = WIFI_PHASE_IDLE;
  s_nextActionMs = now + 200UL;
}

void wifiPrintSerialBeacon() {
  char ipBuf[24] = "0.0.0.0";
  char macBuf[24] = TARGET_MAC;
  char ssidBuf[64] = WIFI_SSID;
  int rssi = 0;

  WITH_STATE_LOCK({
    snprintf(ipBuf, sizeof(ipBuf), "%s", g_state.wifi.ip);
    snprintf(macBuf, sizeof(macBuf), "%s", g_state.wifi.mac);
    snprintf(ssidBuf, sizeof(ssidBuf), "%s", g_state.wifi.ssid);
    rssi = static_cast<int>(g_state.wifi.rssi);
  });

  Serial.printf("[ESP32CAM_NET] ip=%s mac=%s rssi=%d ssid=%s device_id=%s\n",
                ipBuf, macBuf, rssi, ssidBuf, DEVICE_ID);
}

void wifiSendUdpAnnouncement() {
  if (!s_udpActive) {
    return;
  }

  char payload[256];
  size_t payloadLen = buildAnnouncementJson(payload, sizeof(payload));
  if (payloadLen == 0) {
    return;
  }

  const IPAddress globalBroadcast(255, 255, 255, 255);

  // 1. Subnet broadcast (STA subnet or Rescue SoftAP subnet)
  if (s_phase == WIFI_PHASE_CONNECTED && WiFi.status() == WL_CONNECTED) {
    IPAddress localIp = WiFi.localIP();
    IPAddress subnet = WiFi.subnetMask();
    if (localIp != IPAddress(0, 0, 0, 0) && subnet != IPAddress(0, 0, 0, 0)) {
      IPAddress subnetBroadcast = WiFi.calculateBroadcast(localIp, subnet);
      if (subnetBroadcast != globalBroadcast && subnetBroadcast != IPAddress(0, 0, 0, 0)) {
        sendUdpPacketTo(subnetBroadcast, UDP_BEACON_PORT, payload, payloadLen);
      }
    }
  } else if (s_rescueApActive) {
    IPAddress apBroadcast = WiFi.softAPBroadcastIP();
    if (apBroadcast != globalBroadcast && apBroadcast != IPAddress(0, 0, 0, 0)) {
      sendUdpPacketTo(apBroadcast, UDP_BEACON_PORT, payload, payloadLen);
    }
  }

  // 2. Global broadcast 255.255.255.255:4210
  sendUdpPacketTo(globalBroadcast, UDP_BEACON_PORT, payload, payloadLen);

  // 3. Direct unicast to paired bridge_host:4210 (bypasses school AP broadcast isolation!)
  bool isPaired = false;
  char bridgeHostBuf[64] = "";
  WITH_STATE_LOCK({
    isPaired = s_paired;
    snprintf(bridgeHostBuf, sizeof(bridgeHostBuf), "%s", s_bridgeHost);
  });
  if (isPaired && bridgeHostBuf[0] != '\0') {
    IPAddress bridgeIp;
    if (bridgeIp.fromString(bridgeHostBuf)) {
      sendUdpPacketTo(bridgeIp, UDP_BEACON_PORT, payload, payloadLen);
    }
  }
}

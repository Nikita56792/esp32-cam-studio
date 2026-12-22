#pragma once

#include <Arduino.h>
#include <stdbool.h>
#include <stdint.h>

#include "app_state.h"
#include "config.h"

// ============================================================================
// Wi-Fi Manager API (Arduino-ESP32 3.3.8 / ESP-IDF 5.5)
// ============================================================================
// Rock-solid multi-AP enterprise/school Wi-Fi manager:
//  - Non-blocking strongest-BSSID scanner & BSSID-pinned station connect
//  - Power saving disabled (WIFI_PS_NONE) & max TX power (WIFI_POWER_19_5dBm)
//  - Automatic Rescue SoftAP (WIFI_AP_STA) after 45s offline, periodic 30s
//    background rescan, and instant SoftAP shutdown once STA reconnects
//  - mDNS advertiser (esp32cam-7f9d5c.local, _http._tcp:80 + device_id TXT)
//  - UDP Discovery Beacon & Responder on port 4210 (subnet + global + paired)
//  - NVS Preferences persistence for paired Mac Bridge host/port
//  - Machine-parseable [ESP32CAM_NET] serial beacon on IP & every 10s
// ============================================================================

/// Initialize Wi-Fi subsystem, load paired bridge host from NVS, disable
/// power saving, set max TX power and hostname, register Wi-Fi events, and
/// launch the initial non-blocking strongest-BSSID scan for WIFI_SSID.
void wifiManagerInit();

/// Non-blocking state machine tick. Call frequently from loop() without delay.
/// Handles async scan completion, BSSID-pinned connect/reconnect, Rescue AP
/// failover/recovery, telemetry updates into g_state.wifi, mDNS lifecycle,
/// UDP discovery beacon & responder, and periodic [ESP32CAM_NET] serial beacon.
void wifiManagerTick();

/// Persist paired Mac Bridge host & port in NVS Preferences and update
/// g_state.wifi. Passing an empty host clears the pairing.
bool wifiSaveBridgeHost(const String& host, uint16_t port = 8787);

/// Return the persisted Mac Bridge host (empty string if not paired).
String wifiGetBridgeHost();

/// Return the persisted Mac Bridge port (defaults to 8787).
uint16_t wifiGetBridgePort();

/// Convenience status accessors.
bool wifiIsConnected();
bool wifiIsRescueApActive();
bool wifiIsPaired();
String wifiGetIpString();
String wifiGetMacString();

/// Trigger an immediate non-blocking rescan & reconnect to strongest BSSID.
void wifiForceReconnect();

/// Immediately emit the [ESP32CAM_NET] serial beacon line.
void wifiPrintSerialBeacon();

/// Immediately broadcast a UDP JSON discovery announcement (if network is up).
void wifiSendUdpAnnouncement();

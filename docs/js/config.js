/**
 * ESP32-CAM Studio — Shared Device Identity & OV2640 Camera Configuration
 * Exclusive auto-pairing target: ESP32CAM-7F9D5C (38:18:2B:7F:9D:5C)
 * Pure ES Module (no build step required for GitHub Pages).
 */

export const DEVICE_CONFIG = Object.freeze({
  DEVICE_ID: 'ESP32CAM-7F9D5C',
  TARGET_MAC: '38:18:2B:7F:9D:5C',
  PAIR_TOKEN: 'esp32cam-7f9d5c-school-9a4e2c7b',
  DEFAULT_BRIDGE_URL: 'https://158.160.205.107/esp32cam',
  CLOUD_RELAY_URL: 'https://158.160.205.107/esp32cam',
  LOCAL_BRIDGE_URL: 'http://127.0.0.1:8787',
  WIFI_SSID: 'School',

  // Companion network & hardware constants matching firmware/include/config.h
  HOSTNAME: 'esp32cam-7f9d5c',
  MDNS_HOST: 'esp32cam-7f9d5c.local',
  RESCUE_AP_SSID: 'ESP32CAM-7F9D5C-RESCUE',
  RESCUE_AP_IP: '192.168.4.1',
  HTTP_PORT: 80,
  STREAM_PORT: 81,
  UDP_BEACON_PORT: 4210,
  AUDIO_WS_PATH: '/ws/audio',
  EVENTS_WS_PATH: '/ws/events',
  DEFAULT_AUDIO_PIN: 13,
  DEFAULT_AUDIO_DIFF_PIN: 12,
  FLASH_PIN: 4,
  STATUS_LED_PIN: 33,
});

export const STORAGE_KEYS = Object.freeze({
  BRIDGE_URL: 'esp32cam_bridge_url',
  DIRECT_URL: 'esp32cam_direct_url',
  MANUAL_IP: 'esp32cam_manual_ip',
});

/**
 * All 14 OV2640 resolutions with exact Arduino-ESP32 v3.3.8 (espressif__esp32-camera)
 * `framesize_t` enum values and realistic PSRAM JPEG performance profiles.
 */
export const RESOLUTIONS = Object.freeze([
  Object.freeze({
    framesize: 0,
    name: '96X96',
    label: '96×96 (Tiny)',
    width: 96,
    height: 96,
    expectedFpsMin: 25,
    expectedFpsMax: 30,
    expectedFps: 28,
    recommendedQuality: 10,
    tier: 'ultra-fast',
  }),
  Object.freeze({
    framesize: 1,
    name: 'QQVGA',
    label: 'QQVGA (160×120)',
    width: 160,
    height: 120,
    expectedFpsMin: 25,
    expectedFpsMax: 30,
    expectedFps: 28,
    recommendedQuality: 10,
    tier: 'ultra-fast',
  }),
  Object.freeze({
    framesize: 3,
    name: 'QCIF',
    label: 'QCIF (176×144)',
    width: 176,
    height: 144,
    expectedFpsMin: 24,
    expectedFpsMax: 30,
    expectedFps: 27,
    recommendedQuality: 10,
    tier: 'ultra-fast',
  }),
  Object.freeze({
    framesize: 4,
    name: 'HQVGA',
    label: 'HQVGA (240×176)',
    width: 240,
    height: 176,
    expectedFpsMin: 24,
    expectedFpsMax: 30,
    expectedFps: 26,
    recommendedQuality: 10,
    tier: 'fast',
  }),
  Object.freeze({
    framesize: 5,
    name: '240X240',
    label: '240×240 (Square)',
    width: 240,
    height: 240,
    expectedFpsMin: 22,
    expectedFpsMax: 28,
    expectedFps: 25,
    recommendedQuality: 10,
    tier: 'fast',
  }),
  Object.freeze({
    framesize: 6,
    name: 'QVGA',
    label: 'QVGA (320×240)',
    width: 320,
    height: 240,
    expectedFpsMin: 22,
    expectedFpsMax: 28,
    expectedFps: 25,
    recommendedQuality: 10,
    tier: 'fast',
  }),
  Object.freeze({
    framesize: 8,
    name: 'CIF',
    label: 'CIF (400×296)',
    width: 400,
    height: 296,
    expectedFpsMin: 20,
    expectedFpsMax: 26,
    expectedFps: 24,
    recommendedQuality: 11,
    tier: 'fast',
  }),
  Object.freeze({
    framesize: 9,
    name: 'HVGA',
    label: 'HVGA (480×320)',
    width: 480,
    height: 320,
    expectedFpsMin: 18,
    expectedFpsMax: 25,
    expectedFps: 22,
    recommendedQuality: 11,
    tier: 'balanced',
  }),
  Object.freeze({
    framesize: 10,
    name: 'VGA',
    label: 'VGA (640×480)',
    width: 640,
    height: 480,
    expectedFpsMin: 16,
    expectedFpsMax: 24,
    expectedFps: 20,
    recommendedQuality: 12,
    tier: 'balanced',
  }),
  Object.freeze({
    framesize: 11,
    name: 'SVGA',
    label: 'SVGA (800×600)',
    width: 800,
    height: 600,
    expectedFpsMin: 14,
    expectedFpsMax: 22,
    expectedFps: 18,
    recommendedQuality: 12,
    tier: 'balanced',
  }),
  Object.freeze({
    framesize: 12,
    name: 'XGA',
    label: 'XGA (1024×768)',
    width: 1024,
    height: 768,
    expectedFpsMin: 8,
    expectedFpsMax: 14,
    expectedFps: 11,
    recommendedQuality: 14,
    tier: 'hd',
  }),
  Object.freeze({
    framesize: 13,
    name: 'HD',
    label: 'HD (1280×720)',
    width: 1280,
    height: 720,
    expectedFpsMin: 7,
    expectedFpsMax: 13,
    expectedFps: 10,
    recommendedQuality: 14,
    tier: 'hd',
  }),
  Object.freeze({
    framesize: 14,
    name: 'SXGA',
    label: 'SXGA (1280×1024)',
    width: 1280,
    height: 1024,
    expectedFpsMin: 5,
    expectedFpsMax: 10,
    expectedFps: 7.5,
    recommendedQuality: 15,
    tier: 'high-res',
  }),
  Object.freeze({
    framesize: 15,
    name: 'UXGA',
    label: 'UXGA (1600×1200)',
    width: 1600,
    height: 1200,
    expectedFpsMin: 4,
    expectedFpsMax: 8,
    expectedFps: 6,
    recommendedQuality: 16,
    tier: 'high-res',
  }),
]);

/**
 * Normalize a MAC address to uppercase colon-separated form.
 * @param {string | null | undefined} mac
 * @returns {string}
 */
export function normalizeMac(mac) {
  if (!mac || typeof mac !== 'string') return '';
  return mac.trim().replace(/-/g, ':').toUpperCase();
}

/**
 * Verify that an identity or bridge esp object strictly matches this target ESP32-CAM.
 * @param {{ device_id?: string, mac?: string } | null | undefined} info
 * @param {{ requireMac?: boolean }} [options]
 * @returns {boolean}
 */
export function matchesDeviceIdentity(info, { requireMac = false } = {}) {
  if (!info || typeof info !== 'object') return false;
  if (info.device_id !== DEVICE_CONFIG.DEVICE_ID) return false;
  const mac = normalizeMac(info.mac);
  if (requireMac && !mac) return false;
  if (mac && mac !== normalizeMac(DEVICE_CONFIG.TARGET_MAC)) return false;
  return true;
}

/**
 * Find a resolution entry by its OV2640 framesize enum number.
 * @param {number} framesize
 */
export function getResolutionByFramesize(framesize) {
  const num = Number(framesize);
  return RESOLUTIONS.find((r) => r.framesize === num) || null;
}

/**
 * Find a resolution entry by name (case-insensitive, e.g. 'SVGA', 'UXGA').
 * @param {string} name
 */
export function getResolutionByName(name) {
  if (!name || typeof name !== 'string') return null;
  const upper = name.trim().toUpperCase();
  return RESOLUTIONS.find((r) => r.name === upper) || null;
}

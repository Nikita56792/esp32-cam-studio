/**
 * ESP32-CAM Studio (ESP32CAM-7F9D5C) — Main Application Bootstrap
 *
 * Wires:
 *  - EspTransport (auto-pairing Mac Bridge / Direct LAN + events WS)
 *  - StreamEngine (MJPEG fetch/canvas + freeze detector)
 *  - CameraControls (OV2640 sensor + resolutions + flash)
 *  - FinderController (Local Mac Finder + ESP32 SD Explorer)
 *  - RecorderController (Photo / Video / Timelapse on Mac & SD)
 *  - AudioStudio (HW-508 Intercom, Music Streamer, Sirens, Melodies, Piano)
 *  - Tab navigation, Fullscreen, Keyboard Shortcuts, Toasts, Network & Diagnostics
 *  - 2s /api/status telemetry polling synced across all modules
 */

import { DEVICE_CONFIG } from './config.js';
import { EspTransport } from './transport.js';
import { StreamEngine } from './stream_engine.js';
import { CameraControls } from './camera_controls.js';
import { FinderController } from './finder_ui.js';
import { RecorderController } from './recorder_ui.js';
import { AudioStudio } from './audio_studio.js';
import { ThemeManager, MultiTabHub } from './multitab.js';

const STATUS_POLL_MS = 2000;
const TELEMETRY_STALE_MS = 5000;
const PIP_FRAME_INTERVAL_MS = 1000 / 15;
const MAX_DIAG_LOGS = 200;
const TAB_STORAGE_KEY = 'esp32cam_studio_active_tab';
const PIP_STORAGE_KEY = 'esp32cam_studio_pip_enabled';
const ROT_STORAGE_KEY = 'esp32cam_studio_rotation';
const VALID_TABS = ['live', 'record', 'finder', 'audio'];
const BRIDGE_START_CMD = 'cd /Users/nikitasyzdykov/Desktop/esp && ./bridge/start-bridge.sh';

// =============================================================================
// Toast Notifications
// =============================================================================

export function showToast(message, type = 'info', durationMs = 3600) {
  if (!message) return;

  let container = document.getElementById('toastContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toastContainer';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }

  const normalizedType =
    type === 'ok' ? 'success' :
    type === 'warning' ? 'warn' :
    type === 'danger' ? 'error' :
    type;

  const toast = document.createElement('div');
  toast.className = `toast ${normalizedType}`;
  toast.setAttribute('role', normalizedType === 'error' ? 'alert' : 'status');
  toast.textContent = String(message);

  let dismissed = false;
  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(8px)';
    toast.style.transition = 'opacity 180ms ease, transform 180ms ease';
    setTimeout(() => toast.remove(), 200);
  };

  toast.addEventListener('click', dismiss);
  container.appendChild(toast);

  // Keep toast stack clean
  while (container.children.length > 5) {
    container.firstElementChild?.remove();
  }

  if (durationMs > 0) {
    setTimeout(dismiss, durationMs);
  }
}

window.showToast = showToast;

// =============================================================================
// Formatting Helpers
// =============================================================================

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatUptime(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return d > 0 ? `${d}д ${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(h)}:${pad(m)}:${pad(s)}`;
}

function formatKB(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} МБ`;
  return `${Math.round(n / 1024)} КБ`;
}

function isEditableElement(el) {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(el.isContentEditable);
}

// =============================================================================
// Studio Application Controller
// =============================================================================

class StudioApp {
  constructor() {
    this.activeTab = 'live';
    this.latestStatus = null;
    this.latestLocalRecordStatus = null;

    this._pollTimer = null;
    this._pollInFlight = false;
    this._lastSyncedTelemetryAt = 0;
    this._wasEspConnected = false;
    this._wasBridgeConnected = false;
    this._resolutionsLoaded = false;
    this._spacePttActive = false;

    this._pipEnabled = true;
    this._pipRafId = null;
    this._pipLastDrawAt = 0;
    this._pipCtx = null;

    this._rotMode = '0'; // 'auto' | '0' | '90' | '180' | '270'
    this._rotAngle = 0;
    this._autoRotCanvas = null;
    this._autoRotDoneForStream = false;
    this._stageResizeObs = null;

    this.theme = null;
    this.hub = null;
    this.transport = null;
    this.stream = null;
    this.camera = null;
    this.finder = null;
    this.recorder = null;
    this.audio = null;

    this.el = {};
  }

  init() {
    this._cacheElements();
    this._initThemeAndMultiTab();
    this._initTabs();
    this._initRotationControls();
    this._initFullscreen();
    this._initPiP();
    this._initModules();
    this._initTopbarActions();
    this._initStatusLedControls();
    this._initDiagnosticsPanel();
    this._initKeyboardShortcuts();
    this._updatePipVisibility();

    this.appendLog(
      `Инициализация студии (${DEVICE_CONFIG?.DEVICE_ID || 'ESP32CAM-7F9D5C'} / ${DEVICE_CONFIG?.TARGET_MAC || '38:18:2B:7F:9D:5C'})`,
      'info'
    );

    // Start auto-pairing transport
    this.transport.start();
    this._syncTransportInputs();
    this._renderDiagnostics();

    // Start 2s status polling loop (leader-elected across tabs)
    this._startStatusPolling();

    // Expose globally for debugging
    window.studioApp = this;
  }

  _cacheElements() {
    const $ = (id) => document.getElementById(id);
    this.el = {
      // Topbar
      connBadge: $('connBadge'),
      connText: $('connText'),
      connMethodBadge: $('connMethodBadge'),
      deviceIdPill: $('deviceIdPill'),
      wifiRssiPill: $('wifiRssiPill'),
      wifiIpPill: $('wifiIpPill'),
      btnReconnect: $('btnReconnect'),
      btnOpenDiag: $('btnOpenDiag'),
      btnThemeToggle: $('btnThemeToggle'),
      multiTabBadge: $('multiTabBadge'),
      btnNewTab: $('btnNewTab'),
      statusLedModes: $('statusLedModes'),
      statusLedStateText: $('statusLedStateText'),

      // Stage & Stream
      videoStage: $('videoStage'),
      streamImg: $('streamImg'),
      streamCanvas: $('streamCanvas'),
      hudActualFps: $('hudActualFps'),
      btnStreamReload: $('btnStreamReload'),
      btnRotateQuick: $('btnRotateQuick'),
      rotateQuickLabel: $('rotateQuickLabel'),
      rotationModes: $('rotationModes'),
      rotationStateText: $('rotationStateText'),
      btnFullscreen: $('btnFullscreen'),
      hudRecBadge: $('hudRecBadge'),

      // Picture-in-Picture (PiP) Mini-Stream
      pipDock: $('pipDock'),
      pipCanvas: $('pipCanvas'),
      pipFps: $('pipFps'),
      btnPipToggle: $('btnPipToggle'),
      btnPipPhoto: $('btnPipPhoto'),
      btnPipExpand: $('btnPipExpand'),
      btnPipClose: $('btnPipClose'),

      // Network & Diagnostics
      diagGrid: $('diagGrid'),
      bridgeUrlInput: $('bridgeUrlInput'),
      directIpInput: $('directIpInput'),
      btnSaveTransport: $('btnSaveTransport'),
      btnScanNow: $('btnScanNow'),
      btnRebootEsp: $('btnRebootEsp'),
      bridgeInstallCmd: $('bridgeInstallCmd'),
      diagLog: $('diagLog'),
    };
  }

  // ---------------------------------------------------------------------------
  // Theme Manager & Multi-Tab Synchronization
  // ---------------------------------------------------------------------------

  _onHub(eventName, handler) {
    if (!this.hub) return;
    const invoke = (arg1, arg2) => {
      if (typeof Event !== 'undefined' && arg1 instanceof Event) {
        const detail = arg1.detail;
        const payload =
          detail && typeof detail === 'object' && 'payload' in detail ? detail.payload : detail;
        handler(payload, detail);
        return;
      }
      const isEnvelope =
        arg1 &&
        typeof arg1 === 'object' &&
        'payload' in arg1 &&
        ('type' in arg1 || 'from' in arg1 || 'senderId' in arg1 || 'tabId' in arg1);
      handler(isEnvelope ? arg1.payload : arg1, arg2 ?? arg1);
    };

    if (typeof this.hub.on === 'function') {
      this.hub.on(eventName, invoke);
    } else if (typeof this.hub.addEventListener === 'function') {
      this.hub.addEventListener(eventName, invoke);
    }
  }

  _initThemeAndMultiTab() {
    this.theme = new ThemeManager({
      onChange: (t, { broadcast } = {}) => {
        if (broadcast) {
          this.hub?.broadcast('theme', { theme: t });
        }
      },
    });

    if (this.el.btnThemeToggle) {
      if (typeof this.theme.bindButton === 'function') {
        this.theme.bindButton(this.el.btnThemeToggle);
      } else {
        this.el.btnThemeToggle.addEventListener('click', () => {
          this.theme.toggle();
        });
      }
    }

    this.hub = new MultiTabHub();

    this._onHub('peers', (payload) => {
      this._updateMultiTabBadge(payload);
    });
    this._onHub('leader', (payload) => {
      this._updateMultiTabBadge(payload);
    });

    this._onHub('telemetry', (payload) => {
      if (!payload || typeof payload !== 'object') return;
      this._lastSyncedTelemetryAt = Date.now();
      if (payload.status && typeof payload.status === 'object') {
        this._applyTelemetry(payload.status, payload.localRec ?? null);
      }
    });

    this._onHub('theme', (payload) => {
      if (payload?.theme) {
        this.theme.setTheme(payload.theme, { broadcast: false });
      }
    });

    this._onHub('master-volume', (payload) => {
      if (payload) {
        this.audio?.applyRemoteVolume?.(payload);
      }
    });

    this._onHub('audio-lock', (payload) => {
      if (payload) {
        this.audio?.yieldAudioLock?.(payload.ownerTabId ?? payload.tabId ?? payload);
      }
    });

    this._onHub('recording-changed', () => {
      this._pollStatusOnce();
      this.finder?.refreshAll?.().catch(() => {});
    });

    this._onHub('rotation', (payload) => {
      if (payload && typeof payload === 'object') {
        this.setRotation(payload.mode ?? String(payload.angle ?? 0), {
          broadcast: false,
          angleOverride: Number.isFinite(payload.angle) ? payload.angle : null,
        });
      }
    });

    if (this.el.btnNewTab) {
      this.el.btnNewTab.addEventListener('click', () => {
        this.hub?.openNewTab?.(this.activeTab);
      });
    }

    this._updateMultiTabBadge();
  }

  _updateMultiTabBadge(peersInfo = null) {
    const badge = this.el.multiTabBadge;
    if (!badge) return;

    let count = 1;
    if (typeof peersInfo === 'number' && Number.isFinite(peersInfo)) {
      count = Math.max(1, peersInfo);
    } else if (Array.isArray(peersInfo)) {
      const selfId = this.hub?.tabId || this.hub?.id;
      const includesSelf = selfId && peersInfo.some((p) => (p?.id || p?.tabId || p) === selfId);
      count = Math.max(1, includesSelf ? peersInfo.length : peersInfo.length + 1);
    } else if (peersInfo && typeof peersInfo === 'object') {
      if (Number.isFinite(peersInfo.count)) {
        count = Math.max(1, peersInfo.count);
      } else if (Number.isFinite(peersInfo.total)) {
        count = Math.max(1, peersInfo.total);
      } else if (Array.isArray(peersInfo.peers)) {
        const selfId = this.hub?.tabId || this.hub?.id;
        const includesSelf =
          selfId && peersInfo.peers.some((p) => (p?.id || p?.tabId || p) === selfId);
        count = Math.max(1, includesSelf ? peersInfo.peers.length : peersInfo.peers.length + 1);
      } else if (typeof this.hub?.getTabCount === 'function') {
        count = Math.max(1, this.hub.getTabCount());
      } else if (typeof this.hub?.getPeers === 'function') {
        const list = this.hub.getPeers();
        count = Math.max(1, Array.isArray(list) ? list.length : (list?.size || 1));
      }
    } else if (typeof this.hub?.getTabCount === 'function') {
      count = Math.max(1, this.hub.getTabCount());
    } else if (typeof this.hub?.getPeers === 'function') {
      const list = this.hub.getPeers();
      count = Math.max(1, Array.isArray(list) ? list.length : (list?.size || 1));
    }

    const isLeader =
      typeof peersInfo?.isLeader === 'boolean'
        ? peersInfo.isLeader
        : Boolean(this.hub?.isLeader?.() ?? true);

    const label = `${count} вкл.`;
    const textSpan = badge.querySelector?.('.tab-count, .badge-text, [data-tab-count]');
    if (textSpan) {
      textSpan.textContent = label;
    } else {
      badge.textContent = label;
    }

    badge.title = isLeader
      ? 'Синхронизация вкладок (ведущая)'
      : 'Синхронизация вкладок (ведомая)';
    badge.dataset.leader = String(isLeader);
    badge.dataset.tabs = String(count);
    badge.classList.toggle('is-multi', count > 1);
    badge.classList.toggle('is-leader', isLeader);
  }

  // ---------------------------------------------------------------------------
  // Module Wiring
  // ---------------------------------------------------------------------------

  _initModules() {
    this.transport = new EspTransport();

    this.stream = new StreamEngine(this.transport, {
      onStateChange: (st) => {
        if (st?.state === 'live' || st?.state === 'connected') {
          this.appendLog(`Видеопоток активен (${st.stats?.mode || st.mode || 'mjpeg'})`, 'ok');
        } else if (st?.state === 'recovering' || st?.state === 'stalled') {
          this.appendLog('Обнаружено зависание потока — перезапуск…', 'warn');
        }
      },
      onError: (err) => {
        if (err?.message) {
          this.appendLog(`Поток: ${err.message}`, 'warn');
        }
      },
    });

    this.camera = new CameraControls(this.transport, this.stream, {
      onToast: showToast,
      onError: (err) => this.appendLog(`Камера: ${err?.message || err}`, 'error'),
    });

    this.finder = new FinderController(this.transport, {
      onToast: showToast,
    });

    this.recorder = new RecorderController(this.transport, this.finder, {
      onToast: showToast,
      streamEngine: this.stream,
      onRecordingChange: (info) => {
        this.hub?.broadcast('recording-changed', info || {});
      },
    });
    this.recorder.init();

    this.audio = new AudioStudio(this.transport, {
      toast: showToast,
      log: (msg) => this.appendLog(msg, 'info'),
      onVolumeChange: (volState) => {
        this.hub?.broadcast('master-volume', volState);
      },
      onAudioClaim: (claimInfo) => {
        const ownerTabId = this.hub?.tabId || this.hub?.id || null;
        const payload =
          claimInfo && typeof claimInfo === 'object'
            ? { ...claimInfo, ownerTabId: claimInfo.ownerTabId || ownerTabId }
            : { source: claimInfo || 'audio', ownerTabId };
        this.hub?.broadcast('audio-lock', payload);
      },
    });
    this.audio.init();

    // React to transport state & bridge WS events
    this.transport.addEventListener('state', (e) => {
      this._handleTransportState(e.detail || this.transport.getState());
    });

    this.transport.addEventListener('event', (e) => {
      this._handleTransportEvent(e.detail);
    });
  }

  _handleTransportState(state) {
    this._updateTopbar(state);
    this._renderDiagnostics();

    const espNow = Boolean(state.espConnected);
    const bridgeNow = Boolean(state.bridgeConnected);

    if (bridgeNow && !this._wasBridgeConnected) {
      this.appendLog(
        `Mac Bridge подключён (${state.bridgeUrl}, v${state.bridgeVersion || '2.0.0'}, ffmpeg: ${state.ffmpegAvailable ? 'да' : 'нет'})`,
        'ok'
      );
      this.finder?.refreshLocal?.().catch(() => {});
    } else if (!bridgeNow && this._wasBridgeConnected) {
      this.appendLog('Соединение с Mac Bridge потеряно', 'warn');
    }

    if (espNow && !this._wasEspConnected) {
      this.appendLog(
        `Камера ${state.deviceId || 'ESP32CAM-7F9D5C'} подключена (${state.mode === 'bridge' ? 'Mac Bridge' : 'Прямой LAN'}${state.espIp ? ` · ${state.espIp}` : ''})`,
        'ok'
      );
      showToast(`Подключено к ${state.deviceId || 'ESP32CAM-7F9D5C'}`, 'success');

      // Start live MJPEG stream
      const streamUrl = this.transport.getStreamUrl(true);
      if (streamUrl) {
        this.stream.start(streamUrl);
      }

      // Load resolutions & immediately pull status + finder lists
      if (!this._resolutionsLoaded) {
        this._resolutionsLoaded = true;
        this.camera?.loadResolutions?.().catch(() => {
          this._resolutionsLoaded = false;
        });
      }
      this._pollStatusOnce();
      this.finder?.refreshAll?.().catch(() => {});
    } else if (!espNow && this._wasEspConnected) {
      this.appendLog(`Связь с ESP32-CAM прервана${state.lastError ? `: ${state.lastError}` : ''}`, 'warn');
      this.stream.stop();
      this._resolutionsLoaded = false;
    }

    if (state.status === 'mismatch') {
      this.appendLog(`Отклонено чужое устройство: ${state.lastError || 'MAC/ID не совпадает'}`, 'error');
      showToast('Обнаружено другое устройство (не ESP32CAM-7F9D5C)', 'error');
    }

    this._wasEspConnected = espNow;
    this._wasBridgeConnected = bridgeNow;
    this._updatePipVisibility();
  }

  _handleTransportEvent(detail) {
    if (!detail) return;
    if (detail.type === 'events') {
      const rec = detail.recording || detail.local_record || detail.record_status || null;
      if (rec) {
        this.latestLocalRecordStatus = rec;
      }
      if (detail.telemetry && typeof detail.telemetry === 'object') {
        this._applyTelemetry(detail.telemetry, this.latestLocalRecordStatus);
      } else if (rec) {
        this.recorder?.syncStatus?.(this.latestStatus, this.latestLocalRecordStatus);
      }
    } else if (detail.type === 'status') {
      const stObj = detail.data || detail.status || null;
      if (stObj && typeof stObj === 'object') {
        this._applyTelemetry(stObj, detail.localRecordStatus || null);
      }
    } else if (detail.type === 'discover') {
      const found = detail.data?.esp?.connected || detail.data?.espConnected;
      this.appendLog(
        found
          ? `Сканирование завершено: найдена камера ${detail.data?.esp?.ip || ''}`
          : 'Сканирование завершено: камера пока не ответила',
        found ? 'ok' : 'warn'
      );
    } else if (detail.type === 'bridge-event' && detail.payload) {
      const p = detail.payload;
      if (p.local_record || p.record_status || p.recording) {
        this.latestLocalRecordStatus = p.local_record || p.record_status || p.recording;
        this.recorder?.syncStatus?.(this.latestStatus, this.latestLocalRecordStatus);
      }
      if (p.esp_status || p.telemetry) {
        this._applyTelemetry(p.esp_status || p.telemetry, this.latestLocalRecordStatus);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 2s Telemetry Polling (Leader-Elected Across Browser Tabs)
  // ---------------------------------------------------------------------------

  _startStatusPolling() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    this._pollTimer = setInterval(() => {
      if (!this.transport?.isEspConnected()) return;
      const isLeader = !this.hub || this.hub.isLeader();
      const telemetryStale =
        !this._lastSyncedTelemetryAt || Date.now() - this._lastSyncedTelemetryAt > TELEMETRY_STALE_MS;
      if (isLeader || telemetryStale) {
        this._pollStatusOnce();
      }
    }, STATUS_POLL_MS);
  }

  async _pollStatusOnce() {
    if (this._pollInFlight || !this.transport?.isEspConnected()) return;
    this._pollInFlight = true;

    try {
      const statusPromise = this.transport.espJson('/api/status', { timeoutMs: 3500 });
      const localRecPromise = this.transport.isBridgeConnected()
        ? this.transport.bridgeJson('/local/record/status', { timeoutMs: 2500 }).catch(() => null)
        : Promise.resolve(null);

      const [espStatus, localRec] = await Promise.all([statusPromise, localRecPromise]);
      if (espStatus && typeof espStatus === 'object') {
        this._applyTelemetry(espStatus, localRec);
        this.hub?.broadcast('telemetry', { status: espStatus, localRec });
      }
    } catch {
      // Transport watchdog & reconnect logic handles dropped connections
    } finally {
      this._pollInFlight = false;
    }
  }

  _applyTelemetry(status, localRecStatus = null) {
    this.latestStatus = status;
    if (localRecStatus) {
      this.latestLocalRecordStatus = localRecStatus;
    }

    // Sync topbar pills
    if (this.el.deviceIdPill && status.device_id) {
      this.el.deviceIdPill.textContent = status.device_id;
    }
    if (this.el.wifiRssiPill && status.wifi) {
      const rssi = status.wifi.rssi;
      this.el.wifiRssiPill.textContent = Number.isFinite(rssi) ? `Wi-Fi ${rssi} dBm` : 'Wi-Fi — dBm';
    }
    if (this.el.wifiIpPill && status.wifi?.ip) {
      this.el.wifiIpPill.textContent = `IP ${status.wifi.ip}`;
      const lnk = document.getElementById('lnkDirectEspIp');
      if (lnk && status.wifi.ip !== '0.0.0.0') {
        lnk.href = `http://${status.wifi.ip}/`;
        lnk.textContent = `Открыть http://${status.wifi.ip}/`;
      }
    }

    // Sync across all UI modules (RecorderController also manages #hudRecBadge)
    try {
      if (status.camera) {
        this.camera?.syncFromStatus?.(status.camera);
        if (typeof status.camera.expected_fps === 'number') {
          this.stream?.setExpectedFps?.(status.camera.expected_fps);
        }
      }
    } catch (err) {
      console.warn('[App] camera sync error:', err);
    }

    try {
      this.recorder?.syncStatus?.(status, this.latestLocalRecordStatus);
    } catch (err) {
      console.warn('[App] recorder sync error:', err);
    }

    try {
      if (status.sd) {
        this.finder?.syncFromStatus?.(status.sd);
      }
    } catch (err) {
      console.warn('[App] finder sync error:', err);
    }

    try {
      this.audio?.syncFromStatus?.(status);
    } catch (err) {
      console.warn('[App] audio sync error:', err);
    }

    if (status.system?.status_led_mode) {
      this._syncStatusLedUI(status.system.status_led_mode, status.system.status_led_on);
    }

    // Refresh Network & Diagnostics cards
    this._renderDiagnostics();
  }

  _initStatusLedControls() {
    const wrap = this.el.statusLedModes;
    if (!wrap) return;
    wrap.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-led-mode]');
      if (!btn) return;
      const mode = btn.dataset.ledMode;
      this._syncStatusLedUI(mode);
      try {
        const res = await this.transport.espJson('/api/led', {
          method: 'POST',
          body: { mode },
          timeoutMs: 4000,
        });
        this._syncStatusLedUI(res.status_led_mode || mode, res.status_led_on);
        const labels = { auto: 'Авто', on: 'Вкл', off: 'Выкл', blink: 'Мигание' };
        showToast(`Светодиод платы (GPIO 33): ${labels[mode] || mode}`, 'success');
      } catch (err) {
        showToast(`Ошибка управления светодиодом: ${err.message}`, 'error');
      }
    });
  }

  _syncStatusLedUI(mode, isOn) {
    const labels = { auto: 'Авто', on: 'Вкл', off: 'Выкл', blink: 'Мигает' };
    if (this.el.statusLedModes) {
      this.el.statusLedModes.querySelectorAll('[data-led-mode]').forEach((b) => {
        b.classList.toggle('active', b.dataset.ledMode === mode);
      });
    }
    if (this.el.statusLedStateText) {
      const base = labels[mode] || mode;
      this.el.statusLedStateText.textContent =
        typeof isOn === 'boolean' ? `${base} (${isOn ? 'горит' : 'погашен'})` : base;
    }
  }

  // ---------------------------------------------------------------------------
  // Topbar Status & Actions
  // ---------------------------------------------------------------------------

  _updateTopbar(state) {
    const { connBadge, connText, connMethodBadge, wifiRssiPill, wifiIpPill, deviceIdPill } = this.el;

    if (connBadge) {
      connBadge.classList.remove('is-online', 'is-connecting', 'is-offline');
      if (state.espConnected) {
        connBadge.classList.add('is-online');
        connBadge.dataset.state = 'online';
      } else if (state.status === 'connecting' || state.status === 'reconnecting' || state.status === 'bridge-only') {
        connBadge.classList.add('is-connecting');
        connBadge.dataset.state = 'connecting';
      } else {
        connBadge.classList.add('is-offline');
        connBadge.dataset.state = 'offline';
      }
    }

    if (connText) {
      if (state.espConnected) {
        connText.textContent = 'Онлайн';
      } else if (state.bridgeConnected) {
        connText.textContent = 'Ожидание камеры…';
      } else {
        connText.textContent = 'Подключение…';
      }
    }

    if (connMethodBadge) {
      if (state.mode === 'bridge') {
        const isCloud = String(state.bridgeUrl || '').includes('158.160.205.107');
        const prefix = isCloud ? 'Yandex Cloud' : 'Мост Mac';
        const m = state.discoveryMethod ? ` (${state.discoveryMethod})` : '';
        connMethodBadge.textContent = `${prefix}${m}`;
      } else if (state.mode === 'direct') {
        connMethodBadge.textContent = 'Прямой LAN';
      } else {
        connMethodBadge.textContent = 'Автопоиск';
      }
    }

    if (deviceIdPill && state.deviceId) {
      deviceIdPill.textContent = state.deviceId;
    }

    if (wifiIpPill) {
      const ip = this.latestStatus?.wifi?.ip || state.espIp;
      wifiIpPill.textContent = ip ? `IP ${ip}` : 'IP —';
    }

    if (wifiRssiPill) {
      const rssi = this.latestStatus?.wifi?.rssi ?? state.rssi;
      wifiRssiPill.textContent = Number.isFinite(rssi) ? `Wi-Fi ${rssi} dBm` : 'Wi-Fi — dBm';
    }
  }

  _initTopbarActions() {
    if (this.el.btnReconnect) {
      this.el.btnReconnect.addEventListener('click', async () => {
        this.appendLog('Ручное переподключение и поиск камеры…', 'info');
        showToast('Поиск ESP32CAM-7F9D5C…', 'info');
        try {
          await this.transport.triggerDiscover();
          if (this.transport.isEspConnected()) {
            const url = this.transport.getStreamUrl(true);
            if (url) this.stream.restart(url);
            this._pollStatusOnce();
          }
        } catch (err) {
          this.appendLog(`Ошибка переподключения: ${err.message}`, 'error');
          showToast(`Ошибка подключения: ${err.message}`, 'error');
        }
      });
    }

    if (this.el.btnOpenDiag) {
      this.el.btnOpenDiag.addEventListener('click', () => {
        this.switchTab('network');
      });
    }

    if (this.el.btnStreamReload) {
      this.el.btnStreamReload.addEventListener('click', () => {
        const url = this.transport.getStreamUrl(true);
        if (!url) {
          showToast('Камера не подключена — запускаю поиск…', 'warn');
          this.transport.triggerDiscover().catch(() => {});
          return;
        }
        this.appendLog('Перезапуск MJPEG-потока пользователем', 'info');
        this.stream.restart(url);
        showToast('Видеопоток перезапущен', 'info');
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Tabs Navigation (Per-Tab Session + URL Deep-Linking)
  // ---------------------------------------------------------------------------

  _initTabs() {
    const tabButtons = document.querySelectorAll('.nav-tab[data-tab]');
    tabButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.tab;
        if (target) this.switchTab(target);
      });
    });

    // Prioritize URL deep-link, then per-tab sessionStorage, defaulting to 'live'
    let initialTab = null;
    try {
      const fromUrl = this.hub?.getInitialTabFromUrl?.(VALID_TABS);
      if (fromUrl && document.getElementById(`tab-${fromUrl}`)) {
        initialTab = fromUrl;
      }
    } catch {}

    if (!initialTab) {
      try {
        const saved = sessionStorage.getItem(TAB_STORAGE_KEY);
        if (saved && document.getElementById(`tab-${saved}`)) {
          initialTab = saved;
        }
      } catch {}
    }

    this.switchTab(initialTab || 'live', true);

    window.addEventListener('popstate', () => {
      try {
        const fromUrl = this.hub?.getInitialTabFromUrl?.(VALID_TABS);
        if (fromUrl && fromUrl !== this.activeTab && document.getElementById(`tab-${fromUrl}`)) {
          this.switchTab(fromUrl, false);
        }
      } catch {}
    });
  }

  switchTab(tabName, save = true) {
    const panel = document.getElementById(`tab-${tabName}`);
    if (!panel) return;

    this.activeTab = tabName;

    document.querySelectorAll('.nav-tab[data-tab]').forEach((btn) => {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.id === `tab-${tabName}`);
    });

    try {
      sessionStorage.setItem(TAB_STORAGE_KEY, tabName);
    } catch {}

    this.hub?.setActiveTab?.(tabName);
    if (save) {
      this.hub?.syncUrlTab?.(tabName);
    }

    if (tabName === 'finder') {
      this.finder?.refreshAll?.().catch(() => {});
    } else if (tabName === 'network') {
      this._renderDiagnostics();
    }

    this._updatePipVisibility();
  }

  // ---------------------------------------------------------------------------
  // Floating Picture-in-Picture (PiP) Mini-Stream (#pipDock)
  // ---------------------------------------------------------------------------

  _initPiP() {
    try {
      const saved = sessionStorage.getItem(PIP_STORAGE_KEY);
      if (saved === 'false' || saved === '0') {
        this._pipEnabled = false;
      } else if (saved === 'true' || saved === '1') {
        this._pipEnabled = true;
      }
    } catch {}

    if (this.el.btnPipToggle) {
      this.el.btnPipToggle.addEventListener('click', () => {
        this._setPipEnabled(!this._pipEnabled);
      });
    }

    if (this.el.btnPipExpand) {
      this.el.btnPipExpand.addEventListener('click', () => {
        this.switchTab('live');
      });
    }

    if (this.el.btnPipPhoto) {
      this.el.btnPipPhoto.addEventListener('click', () => {
        this.recorder?.takePhoto?.();
      });
    }

    if (this.el.btnPipClose) {
      this.el.btnPipClose.addEventListener('click', () => {
        this._setPipEnabled(false);
      });
    }
  }

  _setPipEnabled(enabled) {
    this._pipEnabled = Boolean(enabled);
    try {
      sessionStorage.setItem(PIP_STORAGE_KEY, this._pipEnabled ? 'true' : 'false');
    } catch {}
    this._updatePipVisibility();
  }

  _updatePipVisibility() {
    const dock = this.el.pipDock;
    const toggleBtn = this.el.btnPipToggle;
    const shouldShow =
      this.activeTab !== 'live' &&
      this._pipEnabled &&
      Boolean(this.transport?.isEspConnected?.());

    if (dock) {
      dock.classList.toggle('hidden', !shouldShow);
    }
    if (toggleBtn) {
      toggleBtn.classList.toggle('active', shouldShow);
      toggleBtn.setAttribute('aria-pressed', String(shouldShow));
      toggleBtn.title = this._pipEnabled
        ? 'Скрыть мини-окно трансляции (PiP)'
        : 'Показать мини-окно трансляции (PiP)';
    }

    if (shouldShow) {
      this._startPipLoop();
    } else {
      this._stopPipLoop();
    }
  }

  _startPipLoop() {
    if (this._pipRafId !== null) return;
    this._pipLastDrawAt = 0;

    const tick = (now) => {
      if (this._pipRafId === null) return;
      this._pipRafId = requestAnimationFrame(tick);

      if (document.hidden) return;
      if (now - this._pipLastDrawAt < PIP_FRAME_INTERVAL_MS) return;
      this._pipLastDrawAt = now;

      this._drawPipFrame();
    };

    this._pipRafId = requestAnimationFrame(tick);
  }

  _stopPipLoop() {
    if (this._pipRafId !== null) {
      cancelAnimationFrame(this._pipRafId);
      this._pipRafId = null;
    }
  }

  _drawPipFrame() {
    const pipCanvas = this.el.pipCanvas;
    if (!pipCanvas) return;

    const srcCanvas = this.el.streamCanvas || document.getElementById('streamCanvas');
    const srcImg = this.el.streamImg || document.getElementById('streamImg');

    let source = null;
    let srcW = 0;
    let srcH = 0;

    if (
      srcCanvas &&
      !srcCanvas.classList.contains('hidden') &&
      srcCanvas.width > 0 &&
      srcCanvas.height > 0
    ) {
      source = srcCanvas;
      srcW = srcCanvas.width;
      srcH = srcCanvas.height;
    } else if (
      srcImg &&
      !srcImg.classList.contains('hidden') &&
      srcImg.complete &&
      srcImg.naturalWidth > 0 &&
      srcImg.naturalHeight > 0
    ) {
      source = srcImg;
      srcW = srcImg.naturalWidth;
      srcH = srcImg.naturalHeight;
    } else if (srcCanvas && srcCanvas.width > 0 && srcCanvas.height > 0) {
      source = srcCanvas;
      srcW = srcCanvas.width;
      srcH = srcCanvas.height;
    }

    if (source && srcW > 0 && srcH > 0) {
      const angle = this._rotAngle || 0;
      const swapped = angle === 90 || angle === 270;
      const effW = swapped ? srcH : srcW;
      const effH = swapped ? srcW : srcH;
      const targetW = 320;
      const targetH = Math.max(120, Math.round((effH / effW) * targetW));
      if (pipCanvas.width !== targetW || pipCanvas.height !== targetH) {
        pipCanvas.width = targetW;
        pipCanvas.height = targetH;
      }
      if (!this._pipCtx || this._pipCtx.canvas !== pipCanvas) {
        this._pipCtx = pipCanvas.getContext('2d', { alpha: false });
      }
      if (this._pipCtx) {
        try {
          this._pipCtx.save();
          if (angle === 0) {
            this._pipCtx.drawImage(source, 0, 0, targetW, targetH);
          } else {
            this._pipCtx.translate(targetW / 2, targetH / 2);
            this._pipCtx.rotate((angle * Math.PI) / 180);
            if (swapped) {
              this._pipCtx.drawImage(source, -targetH / 2, -targetW / 2, targetH, targetW);
            } else {
              this._pipCtx.drawImage(source, -targetW / 2, -targetH / 2, targetW, targetH);
            }
          }
          this._pipCtx.restore();
        } catch {
          try { this._pipCtx.restore(); } catch {}
        }
      }
    }

    if (this.el.pipFps) {
      const hudFps = this.el.hudActualFps || document.getElementById('hudActualFps');
      const fpsText = hudFps?.textContent?.trim();
      if (fpsText) {
        this.el.pipFps.textContent = fpsText;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Video Rotation (0° / 90° / 180° / 270° + Smart Auto Horizon)
  // ---------------------------------------------------------------------------

  _initRotationControls() {
    let saved = '0';
    try {
      const raw = localStorage.getItem(ROT_STORAGE_KEY);
      if (raw && ['auto', '0', '90', '180', '270'].includes(raw)) {
        saved = raw;
      }
    } catch {}

    this.setRotation(saved, { broadcast: false, silent: true });

    if (this.el.btnRotateQuick) {
      this.el.btnRotateQuick.addEventListener('click', () => {
        this.rotateStep(90);
      });
    }

    if (this.el.rotationModes) {
      this.el.rotationModes.addEventListener('click', (ev) => {
        const btn = ev.target.closest('[data-rot]');
        if (!btn) return;
        const mode = btn.dataset.rot;
        if (!mode) return;
        this.setRotation(mode, { broadcast: true, forceAutoNow: mode === 'auto' });
      });
    }

    // Recalculate optimal 90°/270° fit scale whenever stage resizes or frame loads
    if (typeof ResizeObserver !== 'undefined' && this.el.videoStage) {
      this._stageResizeObs = new ResizeObserver(() => this._updateRotationScale());
      this._stageResizeObs.observe(this.el.videoStage);
    }
    window.addEventListener('resize', () => this._updateRotationScale());
    document.addEventListener('fullscreenchange', () => {
      setTimeout(() => this._updateRotationScale(), 60);
    });
    if (this.el.streamImg) {
      this.el.streamImg.addEventListener('load', () => {
        this._updateRotationScale();
        if (this._rotMode === 'auto' && !this._autoRotDoneForStream) {
          this._runAutoRotation(false);
        }
      });
    }
    // Periodic check for canvas-mode auto-rotation once first frame arrives
    setInterval(() => {
      if (this._rotMode === 'auto' && !this._autoRotDoneForStream) {
        this._runAutoRotation(false);
      } else if (this._rotAngle === 90 || this._rotAngle === 270) {
        this._updateRotationScale();
      }
    }, 1200);
  }

  rotateStep(deltaDeg = 90) {
    const nextAngle = ((this._rotAngle + deltaDeg) % 360 + 360) % 360;
    this.setRotation(String(nextAngle), { broadcast: true });
  }

  setRotation(mode, { broadcast = true, silent = false, forceAutoNow = false, angleOverride = null } = {}) {
    const valid = ['auto', '0', '90', '180', '270'];
    const normalized = valid.includes(String(mode)) ? String(mode) : '0';
    this._rotMode = normalized;

    try {
      localStorage.setItem(ROT_STORAGE_KEY, normalized);
    } catch {}

    if (normalized === 'auto') {
      if (Number.isFinite(angleOverride)) {
        this._rotAngle = ((angleOverride % 360) + 360) % 360;
      } else if (forceAutoNow) {
        this._autoRotDoneForStream = false;
        this._runAutoRotation(!silent);
      } else {
        this._autoRotDoneForStream = false;
      }
    } else {
      this._rotAngle = Number(normalized) || 0;
    }

    this._applyRotationVisual();

    if (broadcast) {
      this.hub?.broadcast('rotation', { mode: this._rotMode, angle: this._rotAngle });
    }
    if (!silent && normalized !== 'auto') {
      showToast(`Поворот видео: ${this._rotAngle}°`, 'info', 1400);
    }
  }

  _applyRotationVisual() {
    const stage = this.el.videoStage;
    if (stage) {
      stage.dataset.rot = String(this._rotAngle);
    }
    this._updateRotationScale();

    if (this.el.rotateQuickLabel) {
      this.el.rotateQuickLabel.textContent =
        this._rotMode === 'auto' ? `Авто ${this._rotAngle}°` : `${this._rotAngle}°`;
    }
    if (this.el.btnRotateQuick) {
      this.el.btnRotateQuick.classList.toggle('active', this._rotAngle !== 0 || this._rotMode === 'auto');
    }
    if (this.el.rotationStateText) {
      this.el.rotationStateText.textContent =
        this._rotMode === 'auto' ? `Авто (${this._rotAngle}°)` : `${this._rotAngle}°`;
    }
    if (this.el.rotationModes) {
      this.el.rotationModes.querySelectorAll('[data-rot]').forEach((b) => {
        b.classList.toggle('active', b.dataset.rot === this._rotMode);
      });
    }
  }

  _updateRotationScale() {
    const stage = this.el.videoStage;
    if (!stage) return;
    if (this._rotAngle !== 90 && this._rotAngle !== 270) {
      stage.style.removeProperty('--rot-scale');
      return;
    }

    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const srcCanvas = this.el.streamCanvas || document.getElementById('streamCanvas');
    const srcImg = this.el.streamImg || document.getElementById('streamImg');

    let natW = 4;
    let natH = 3;
    if (srcCanvas && !srcCanvas.classList.contains('hidden') && srcCanvas.width > 0 && srcCanvas.height > 0) {
      natW = srcCanvas.width;
      natH = srcCanvas.height;
    } else if (srcImg && !srcImg.classList.contains('hidden') && srcImg.naturalWidth > 0 && srcImg.naturalHeight > 0) {
      natW = srcImg.naturalWidth;
      natH = srcImg.naturalHeight;
    }

    const r = natW / natH;
    const drawW = Math.min(rect.width, rect.height * r);
    const drawH = drawW / r;
    const scale = Math.min(rect.width / drawH, rect.height / drawW);
    if (Number.isFinite(scale) && scale > 0.2 && scale < 3) {
      stage.style.setProperty('--rot-scale', scale.toFixed(4));
    }
  }

  /**
   * Smart Auto-Orientation heuristic:
   * Samples the current live frame into a tiny 48×48 grid and checks which side
   * (top / right / bottom / left) has the brightest ceiling/sky/wall luminance
   * relative to the opposite side, rotating so the brighter side sits at the top.
   */
  _runAutoRotation(announce = true) {
    const srcCanvas = this.el.streamCanvas || document.getElementById('streamCanvas');
    const srcImg = this.el.streamImg || document.getElementById('streamImg');
    let source = null;
    if (srcCanvas && !srcCanvas.classList.contains('hidden') && srcCanvas.width > 0 && srcCanvas.height > 0) {
      source = srcCanvas;
    } else if (srcImg && !srcImg.classList.contains('hidden') && srcImg.complete && srcImg.naturalWidth > 0) {
      source = srcImg;
    }
    if (!source) return false;

    try {
      if (!this._autoRotCanvas) {
        this._autoRotCanvas = document.createElement('canvas');
        this._autoRotCanvas.width = 48;
        this._autoRotCanvas.height = 48;
      }
      const ctx = this._autoRotCanvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(source, 0, 0, 48, 48);
      const { data } = ctx.getImageData(0, 0, 48, 48);

      const bandLuma = (x0, y0, x1, y1) => {
        let sum = 0;
        let cnt = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const o = (y * 48 + x) * 4;
            sum += data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114;
            cnt++;
          }
        }
        return cnt ? sum / cnt : 0;
      };

      const topL = bandLuma(6, 0, 42, 14);
      const botL = bandLuma(6, 34, 42, 48);
      const leftL = bandLuma(0, 6, 14, 42);
      const rightL = bandLuma(34, 6, 48, 42);

      // Contrast score for each candidate rotation (bringing brightest side to top)
      const candidates = [
        { angle: 0,   score: topL - botL },
        { angle: 90,  score: leftL - rightL },
        { angle: 180, score: botL - topL },
        { angle: 270, score: rightL - leftL },
      ];
      candidates.sort((a, b) => b.score - a.score);
      const best = candidates[0];

      this._autoRotDoneForStream = true;
      if (best && best.score > 4) {
        this._rotAngle = best.angle;
        this._applyRotationVisual();
        this.hub?.broadcast('rotation', { mode: 'auto', angle: this._rotAngle });
        if (announce) {
          showToast(`Автоповорот: ${this._rotAngle}°`, 'success', 1800);
        }
      } else if (announce) {
        showToast(`Автоповорот: ${this._rotAngle}° (ровный свет)`, 'info', 1800);
      }
      return true;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Fullscreen
  // ---------------------------------------------------------------------------

  _initFullscreen() {
    const btn = this.el.btnFullscreen;
    const stage = this.el.videoStage || document.documentElement;
    if (!btn) return;

    btn.addEventListener('click', () => this.toggleFullscreen());

    document.addEventListener('fullscreenchange', () => {
      const isFs = Boolean(document.fullscreenElement);
      btn.classList.toggle('active', isFs);
      stage?.classList?.toggle('is-fullscreen', isFs);
    });
  }

  async toggleFullscreen() {
    const stage = this.el.videoStage || document.documentElement;
    try {
      if (!document.fullscreenElement) {
        if (stage.requestFullscreen) {
          await stage.requestFullscreen();
        } else if (stage.webkitRequestFullscreen) {
          stage.webkitRequestFullscreen();
        }
      } else {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
          document.webkitExitFullscreen();
        }
      }
    } catch (err) {
      showToast(`Полноэкранный режим недоступен: ${err.message}`, 'warn');
    }
  }

  // ---------------------------------------------------------------------------
  // Keyboard Shortcuts
  // ---------------------------------------------------------------------------

  _initKeyboardShortcuts() {
    const tabOrder = ['live', 'record', 'finder', 'audio'];

    document.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableElement(e.target)) return;

      // Escape: stop audio & close modals
      if (e.key === 'Escape') {
        this.finder?.closePreview?.();
        const formatModal = document.getElementById('formatModal');
        if (formatModal && !formatModal.classList.contains('hidden')) {
          formatModal.classList.add('hidden');
          return;
        }
        if (
          this.activeTab === 'audio' ||
          this.audio?._isAnyAudioPlaying?.() ||
          this.audio?._micActive ||
          this.audio?._musicPlaying
        ) {
          this.audio.stopAll();
        }
        return;
      }

      // Tabs 1-4
      if (e.key >= '1' && e.key <= '4') {
        const idx = Number(e.key) - 1;
        if (tabOrder[idx]) {
          e.preventDefault();
          this.switchTab(tabOrder[idx]);
        }
        return;
      }

      // Volume step down / up ([ / ])
      if (e.key === '[') {
        e.preventDefault();
        this.audio?.adjustVolume?.(-10);
        return;
      }
      if (e.key === ']') {
        e.preventDefault();
        this.audio?.adjustVolume?.(10);
        return;
      }

      // Spacebar PTT on Audio tab
      if (e.code === 'Space' && this.activeTab === 'audio') {
        if (!e.repeat && !this._spacePttActive) {
          e.preventDefault();
          this._spacePttActive = true;
          this.audio?.startMic?.('ptt');
        } else {
          e.preventDefault();
        }
        return;
      }

      const key = e.key.toLowerCase();
      if (key === 't') {
        e.preventDefault();
        const nextTheme =
          this.theme?.toggle?.() ||
          this.theme?.getTheme?.() ||
          document.documentElement.dataset.theme;
        showToast(nextTheme === 'light' ? 'Светлая тема' : 'Тёмная тема', 'info', 1800);
      } else if (key === 'v') {
        e.preventDefault();
        this.audio?.toggleMute?.();
      } else if (key === 'o') {
        e.preventDefault();
        this.rotateStep(90);
      } else if (key === 'f') {
        e.preventDefault();
        this.toggleFullscreen();
      } else if (key === 'p') {
        e.preventDefault();
        this.recorder?.takePhoto?.();
      } else if (key === 'r') {
        e.preventDefault();
        this.recorder?.toggleVideo?.();
      } else if (key === 'l') {
        e.preventDefault();
        this.camera?.toggleFlash?.();
      } else if (key === 'm') {
        e.preventDefault();
        if (this.audio?._micActive) {
          this.audio.stopMic();
        } else {
          this.audio?.startMic?.('continuous');
        }
      }
    });

    document.addEventListener('keyup', (e) => {
      if (e.code === 'Space' && this._spacePttActive) {
        this._spacePttActive = false;
        if (this.audio?._micMode === 'ptt') {
          this.audio.stopMic();
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Network & Diagnostics Panel
  // ---------------------------------------------------------------------------

  _syncTransportInputs() {
    const st = this.transport.getState();
    if (this.el.bridgeUrlInput && st.bridgeUrl) {
      this.el.bridgeUrlInput.value = st.bridgeUrl;
    }
    if (this.el.directIpInput && st.directUrl) {
      try {
        const u = new URL(st.directUrl);
        this.el.directIpInput.value = u.hostname;
      } catch {
        this.el.directIpInput.value = st.directUrl;
      }
    }
    if (this.el.bridgeInstallCmd) {
      this.el.bridgeInstallCmd.textContent = BRIDGE_START_CMD;
      this.el.bridgeInstallCmd.title = 'Нажмите, чтобы скопировать команду запуска Mac Bridge';
      this.el.bridgeInstallCmd.style.cursor = 'pointer';
    }
  }

  _initDiagnosticsPanel() {
    const { bridgeInstallCmd, btnSaveTransport, btnScanNow, btnRebootEsp } = this.el;

    if (bridgeInstallCmd) {
      bridgeInstallCmd.addEventListener('click', async () => {
        const cmd = bridgeInstallCmd.textContent.trim();
        try {
          await navigator.clipboard.writeText(cmd);
          showToast('Команда запуска Mac Bridge скопирована', 'success');
        } catch {
          showToast('Выделите и скопируйте команду вручную', 'info');
        }
      });
    }

    if (btnSaveTransport) {
      btnSaveTransport.addEventListener('click', async () => {
        const bridgeUrl = (this.el.bridgeUrlInput?.value || '').trim();
        const directIp = (this.el.directIpInput?.value || '').trim();

        btnSaveTransport.disabled = true;
        try {
          if (bridgeUrl) {
            await this.transport.setBridgeUrl(bridgeUrl);
            this.appendLog(`Сохранён URL моста: ${bridgeUrl}`, 'info');
          }
          if (directIp) {
            await this.transport.setManualIp(directIp);
            this.appendLog(`Применён прямой IP ESP32: ${directIp}`, 'info');
          } else {
            await this.transport.setManualIp('');
          }
          showToast('Настройки транспорта сохранены и применены', 'success');
          this._renderDiagnostics();
        } catch (err) {
          this.appendLog(`Ошибка настройки транспорта: ${err.message}`, 'error');
          showToast(`Ошибка транспорта: ${err.message}`, 'error');
        } finally {
          btnSaveTransport.disabled = false;
        }
      });
    }

    if (btnScanNow) {
      btnScanNow.addEventListener('click', async () => {
        btnScanNow.disabled = true;
        this.appendLog('Запуск 4-методного сканирования (Serial + UDP 4210 + mDNS + Subnet)…', 'info');
        showToast('Сканирование сети для ESP32CAM-7F9D5C…', 'info');

        try {
          const res = await this.transport.triggerDiscover();
          const connected = this.transport.isEspConnected() || Boolean(res?.esp?.connected);
          if (connected) {
            showToast(`Камера найдена: ${res?.esp?.ip || this.transport.getState().espIp || 'OK'}`, 'success');
          } else {
            showToast('Камера не обнаружена. Проверьте питание ESP32 и Wi-Fi School.', 'warn');
          }
        } catch (err) {
          this.appendLog(`Ошибка сканирования: ${err.message}`, 'error');
          showToast(`Ошибка сканирования: ${err.message}`, 'error');
        } finally {
          btnScanNow.disabled = false;
          this._renderDiagnostics();
        }
      });
    }

    if (btnRebootEsp) {
      btnRebootEsp.addEventListener('click', async () => {
        if (!this.transport.isEspConnected()) {
          showToast('Камера не подключена', 'warn');
          return;
        }
        const confirmed = window.confirm('Перезагрузить ESP32-CAM (ESP32CAM-7F9D5C)? Трансляция прервётся на ~5–8 секунд.');
        if (!confirmed) return;

        btnRebootEsp.disabled = true;
        try {
          this.appendLog('Отправка команды перезагрузки POST /api/system/reboot…', 'warn');
          await this.transport.espJson('/api/system/reboot', { method: 'POST', timeoutMs: 3000 }).catch(() => ({}));
          this.stream.stop();
          showToast('ESP32-CAM перезагружается… Переподключение через несколько секунд', 'warn', 5000);
          setTimeout(() => {
            this.transport.triggerDiscover().catch(() => {});
          }, 5500);
        } catch (err) {
          this.appendLog(`Ошибка перезагрузки: ${err.message}`, 'error');
          showToast(`Ошибка перезагрузки: ${err.message}`, 'error');
        } finally {
          btnRebootEsp.disabled = false;
        }
      });
    }
  }

  _renderDiagnostics() {
    const grid = this.el.diagGrid;
    if (!grid) return;

    const st = this.transport ? this.transport.getState() : {};
    const t = this.latestStatus || {};
    const wifi = t.wifi || {};
    const sys = t.system || {};
    const cam = t.camera || {};
    const sd = t.sd || {};
    const aud = t.audio || {};
    const streamStats = this.stream ? this.stream.getStats() : {};

    const cards = [
      {
        label: 'Устройство',
        value: t.device_id || st.deviceId || 'ESP32CAM-7F9D5C',
        tone: 'cyan',
      },
      {
        label: 'MAC-адрес',
        value: t.mac || st.espMac || st.targetMac || '38:18:2B:7F:9D:5C',
        tone: '',
      },
      {
        label: 'Режим связи',
        value: st.espConnected
          ? (st.mode === 'bridge' ? `Mac Bridge (${st.discoveryMethod || 'OK'})` : 'Прямой LAN')
          : st.bridgeConnected
            ? 'Мост онлайн · Поиск ESP'
            : 'Отключено',
        tone: st.espConnected ? 'emerald' : st.bridgeConnected ? 'amber' : 'crimson',
      },
      {
        label: 'IP / Wi-Fi',
        value: wifi.ip || st.espIp
          ? `${wifi.ip || st.espIp} (${wifi.ssid || 'School'})`
          : 'Ожидание IP…',
        tone: wifi.ip || st.espIp ? 'cyan' : 'amber',
      },
      {
        label: 'Сигнал Wi-Fi',
        value: Number.isFinite(wifi.rssi ?? st.rssi)
          ? `${wifi.rssi ?? st.rssi} dBm${wifi.channel ? ` · CH ${wifi.channel}` : ''}`
          : '—',
        tone: (wifi.rssi ?? st.rssi ?? -99) > -72 ? 'emerald' : 'amber',
      },
      {
        label: 'Видеопоток',
        value: cam.resolution
          ? `${cam.resolution} · ${(streamStats.actualFps || cam.actual_fps || 0).toFixed(1)} FPS`
          : '—',
        tone: 'cyan',
      },
      {
        label: 'Память ESP32',
        value: sys.free_heap
          ? `Heap ${formatKB(sys.free_heap)} · PSRAM ${formatKB(sys.free_psram)}`
          : '—',
        tone: '',
      },
      {
        label: 'Аптайм / CPU',
        value: t.uptime_ms
          ? `${formatUptime(t.uptime_ms)} · ${sys.cpu_mhz || 240} МГц`
          : '—',
        tone: '',
      },
      {
        label: 'SD-карта (1-bit)',
        value: sd.mounted
          ? `${Math.round(sd.free_mb ?? 0)} / ${Math.round(sd.total_mb ?? 0)} МБ своб.`
          : sd.mounted === false
            ? 'Не смонтирована'
            : '—',
        tone: sd.mounted ? 'emerald' : 'amber',
      },
      {
        label: 'Аудио HW-508',
        value: aud.pin !== undefined
          ? `GPIO ${aud.pin}${aud.differential ? ` + ${aud.diff_pin} (+6дБ)` : ''} · ${aud.mode || 'idle'}`
          : 'GPIO 13 (готов)',
        tone: aud.differential ? 'emerald' : '',
      },
      {
        label: 'Mac Bridge / FFmpeg',
        value: st.bridgeConnected
          ? `v${st.bridgeVersion || '2.0.0'} · ffmpeg: ${st.ffmpegAvailable ? 'готов' : 'не найден'}`
          : 'Не запущен',
        tone: st.bridgeConnected ? 'emerald' : 'amber',
      },
      {
        label: 'WebSocket событий',
        value: st.wsConnected ? 'Активен (/ws/events)' : (st.mode === 'direct' ? 'HTTP-опрос 2с' : 'Ожидание'),
        tone: st.wsConnected ? 'emerald' : '',
      },
    ];

    grid.innerHTML = cards
      .map(
        (c) =>
          `<div class="diag-card"><span class="diag-label">${escapeHtml(c.label)}</span><span class="diag-value ${escapeHtml(c.tone)}">${escapeHtml(c.value)}</span></div>`
      )
      .join('');
  }

  appendLog(message, level = 'info') {
    const logEl = this.el.diagLog;
    if (!logEl) return;

    const now = new Date();
    const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    const cls =
      level === 'error' ? 'log-error' :
      level === 'warn' ? 'log-warn' :
      level === 'ok' || level === 'success' ? 'log-ok' :
      'log-info';

    const line = document.createElement('div');
    line.className = `log-entry ${cls}`;
    line.textContent = `[${ts}] ${message}`;
    logEl.appendChild(line);

    while (logEl.children.length > MAX_DIAG_LOGS) {
      logEl.firstElementChild?.remove();
    }

    logEl.scrollTop = logEl.scrollHeight;
  }
}

// =============================================================================
// Bootstrap on DOMContentLoaded
// =============================================================================

const app = new StudioApp();

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => app.init(), { once: true });
} else {
  app.init();
}

export default app;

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

const STATUS_POLL_MS = 2000;
const MAX_DIAG_LOGS = 200;
const TAB_STORAGE_KEY = 'esp32cam_studio_active_tab';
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
    this._wasEspConnected = false;
    this._wasBridgeConnected = false;
    this._resolutionsLoaded = false;
    this._spacePttActive = false;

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
    this._initTabs();
    this._initFullscreen();
    this._initModules();
    this._initTopbarActions();
    this._initStatusLedControls();
    this._initDiagnosticsPanel();
    this._initKeyboardShortcuts();

    this.appendLog(
      `Инициализация студии (${DEVICE_CONFIG?.DEVICE_ID || 'ESP32CAM-7F9D5C'} / ${DEVICE_CONFIG?.TARGET_MAC || '38:18:2B:7F:9D:5C'})`,
      'info'
    );

    // Start auto-pairing transport
    this.transport.start();
    this._syncTransportInputs();
    this._renderDiagnostics();

    // Start 2s status polling loop (fetches only when connected)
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
      statusLedModes: $('statusLedModes'),
      statusLedStateText: $('statusLedStateText'),

      // Stage & Stream
      videoStage: $('videoStage'),
      btnStreamReload: $('btnStreamReload'),
      btnFullscreen: $('btnFullscreen'),
      hudRecBadge: $('hudRecBadge'),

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
    });
    this.recorder.init();

    this.audio = new AudioStudio(this.transport, {
      toast: showToast,
      log: (msg) => this.appendLog(msg, 'info'),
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
  // 2s Telemetry Polling
  // ---------------------------------------------------------------------------

  _startStatusPolling() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    this._pollTimer = setInterval(() => {
      if (this.transport?.isEspConnected()) {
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
        connText.textContent = 'Камера онлайн';
      } else if (state.bridgeConnected) {
        connText.textContent = 'Мост готов · Поиск ESP…';
      } else if (state.status === 'connecting' || state.status === 'reconnecting') {
        connText.textContent = 'Поиск камеры…';
      } else if (state.status === 'mismatch') {
        connText.textContent = 'Несовпадение MAC';
      } else {
        connText.textContent = 'Нет соединения';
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
  // Tabs Navigation
  // ---------------------------------------------------------------------------

  _initTabs() {
    const tabButtons = document.querySelectorAll('.nav-tab[data-tab]');
    tabButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.tab;
        if (target) this.switchTab(target);
      });
    });

    // Restore last active tab if valid
    try {
      const saved = localStorage.getItem(TAB_STORAGE_KEY);
      if (saved && document.getElementById(`tab-${saved}`)) {
        this.switchTab(saved, false);
      }
    } catch {}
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

    if (save) {
      try {
        localStorage.setItem(TAB_STORAGE_KEY, tabName);
      } catch {}
    }

    if (tabName === 'finder') {
      this.finder?.refreshAll?.().catch(() => {});
    } else if (tabName === 'network') {
      this._renderDiagnostics();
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
    const tabOrder = ['live', 'record', 'finder', 'audio', 'network'];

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
        if (this.activeTab === 'audio' || this.audio?._micActive || this.audio?._musicPlaying) {
          this.audio.stopAll();
        }
        return;
      }

      // Tabs 1-5
      if (e.key >= '1' && e.key <= '5') {
        const idx = Number(e.key) - 1;
        if (tabOrder[idx]) {
          e.preventDefault();
          this.switchTab(tabOrder[idx]);
        }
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
      if (key === 'f') {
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

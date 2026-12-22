/**
 * ESP32-CAM Studio — Recording Studio Controller (Photo, Video & Timelapse)
 *
 * Exports `RecorderController`:
 * - Supports BOTH recording targets seamlessly:
 *   - SD Card (`target = "sd"`): ESP32 endpoints
 *       POST /api/record/photo
 *       POST /api/record/video/start | /api/record/video/stop
 *       POST /api/record/timelapse/start | /api/record/timelapse/stop
 *   - Local (`target = "local"`):
 *       - Mac Bridge connected -> Bridge ffmpeg endpoints
 *           POST /local/record/photo
 *           POST /local/record/video/start | /local/record/video/stop
 *           POST /local/record/timelapse/start | /local/record/timelapse/stop
 *           GET  /local/record/status
 *       - Standalone (no Bridge) -> Canvas (`#streamCanvas` / `#streamImg` / snapshot)
 *           + MediaRecorder + `BrowserVault` (from `./finder_ui.js`)
 * - Binds all controls in `#tab-record` plus `#btnQuickPhoto` and `#btnQuickRec` on the stage.
 * - Updates `#hudRecBadge`, `#videoStatusBox`, `#tlStatusBox`, and triggers `finder.refreshAll()`.
 */

import { BrowserVault } from './finder_ui.js';

const DEFAULT_PAIR_TOKEN = 'esp32cam-7f9d5c-school-9a4e2c7b';
const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8787';
const STORAGE_KEY_TARGET = 'esp32cam_record_target';
const MAX_BROWSER_TL_COMPILE_FRAMES = 600;

function pad2(n) {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? `${pad2(h)}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  const val = b / Math.pow(1024, i);
  return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

function makeTimestamp() {
  const d = new Date();
  return (
    d.getFullYear() +
    pad2(d.getMonth() + 1) +
    pad2(d.getDate()) +
    '_' +
    pad2(d.getHours()) +
    pad2(d.getMinutes()) +
    pad2(d.getSeconds())
  );
}

function sanitizePrefix(raw, fallback) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned || fallback;
}

function basename(path) {
  return String(path || '').split('/').filter(Boolean).pop() || '';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pickSupportedVideoMime() {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return { mimeType: '', ext: 'webm' };
  }
  const candidates = [
    { mimeType: 'video/webm;codecs=vp9', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8', ext: 'webm' },
    { mimeType: 'video/webm', ext: 'webm' },
    { mimeType: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
    { mimeType: 'video/mp4', ext: 'mp4' },
  ];
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c.mimeType)) return c;
    } catch {
      // ignore
    }
  }
  return { mimeType: '', ext: 'webm' };
}

export class RecorderController {
  /**
   * Supports flexible instantiation:
   *  - new RecorderController(transport, finder, opts)
   *  - new RecorderController(transport, opts)
   *  - new RecorderController({ transport, api, finder, streamEngine, toast, ... })
   */
  constructor(transportOrOpts = {}, finderOrOpts = null, extraOpts = {}) {
    let transport;
    let finder;
    let opts;

    if (
      transportOrOpts &&
      typeof transportOrOpts === 'object' &&
      ('transport' in transportOrOpts || 'api' in transportOrOpts || 'client' in transportOrOpts)
    ) {
      transport = transportOrOpts.transport || transportOrOpts.api || transportOrOpts.client;
      finder = transportOrOpts.finder || finderOrOpts || null;
      opts = { ...transportOrOpts, ...(extraOpts || {}) };
    } else {
      transport = transportOrOpts;
      if (finderOrOpts && typeof finderOrOpts.refreshAll === 'function') {
        finder = finderOrOpts;
        opts = extraOpts || {};
      } else if (
        finderOrOpts &&
        typeof finderOrOpts === 'object' &&
        ('finder' in finderOrOpts ||
          'toast' in finderOrOpts ||
          'onToast' in finderOrOpts ||
          'showToast' in finderOrOpts ||
          'streamEngine' in finderOrOpts ||
          'streamImg' in finderOrOpts)
      ) {
        finder = finderOrOpts.finder || null;
        opts = { ...finderOrOpts, ...(extraOpts || {}) };
      } else {
        finder = finderOrOpts;
        opts = extraOpts || {};
      }
    }

    this.transport = transport || {};
    this.api = this.transport; // alias for compatibility
    this.finder = finder || null;
    this.streamEngine = opts?.streamEngine || null;
    this.opts = opts || {};

    this.target = this._loadSavedTarget(); // 'local' | 'sd'
    this._bound = false;
    this._transportListenersBound = false;
    this._vault = null;
    this._sdMounted = null;
    this._photoBusy = false;
    this._uiTickTimer = null;
    this._bridgePollTimer = null;

    this.video = {
      active: false,
      activeTarget: null, // 'sd' | 'local-bridge' | 'local-browser'
      startedAt: 0,
      elapsed_s: 0,
      frames: 0,
      bytes: 0,
      file: '',
      fps: 15,
      maxDuration_s: 120,
      lastSaved: '',
      error: '',
      stopping: false,
    };

    this.timelapse = {
      active: false,
      activeTarget: null, // 'sd' | 'local-bridge' | 'local-browser'
      compiling: false,
      startedAt: 0,
      elapsed_s: 0,
      count: 0,
      maxFrames: 120,
      duration_s: 0,
      interval_ms: 5000,
      outputFps: 24,
      compileMp4: true,
      mode: 'frames',
      file: '',
      lastSaved: '',
      error: '',
      stopping: false,
    };

    this.photo = {
      lastSaved: '',
      lastTarget: '',
      count: 0,
      error: '',
    };

    // Standalone Browser Video runtime
    this._brVideo = {
      canvas: null,
      ctx: null,
      stream: null,
      recorder: null,
      chunks: [],
      pumpTimer: null,
      pumping: false,
      sourceMode: 'canvas', // 'canvas' | 'img' | 'fetch'
      ext: 'webm',
      mimeType: 'video/webm',
      prefix: 'VID',
      folder: '/videos',
      filename: '',
      stopResolver: null,
    };

    // Standalone Browser Timelapse runtime
    this._brTl = {
      timer: null,
      capturing: false,
      cancelled: false,
      frames: [], // { blob, name, ts }
      sessionFolder: '',
      prefix: 'TL',
      compileVideo: true,
      outputFps: 24,
      interval_ms: 5000,
      maxFrames: 120,
      duration_s: 0,
      quality: 10,
    };

    this.els = {};
    this._onTransportState = () => {
      this._syncTargetUI();
      this._renderAll();
    };
    this._onTransportEvent = (ev) => {
      const detail = ev?.detail;
      if (!detail || typeof detail !== 'object') return;
      if (detail.type === 'events') {
        this.updateFromStatus(detail.telemetry || null, detail.recording || null);
      } else if (detail.type === 'status') {
        this.updateFromStatus(detail.data || detail.telemetry || null, detail.recording || null);
      }
    };

    if (this.opts.autoInit !== false && typeof document !== 'undefined') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => this.init(), { once: true });
      } else {
        this.init();
      }
    }
  }

  _loadSavedTarget() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_TARGET);
      if (saved === 'sd' || saved === 'local') return saved;
    } catch {
      // ignore storage errors
    }
    return 'local';
  }

  setFinder(finder) {
    this.finder = finder;
    if (finder?.vault instanceof BrowserVault) {
      this._vault = finder.vault;
    }
  }

  bindUI() {
    return this.init();
  }

  init() {
    if (this._bound || typeof document === 'undefined') return this;
    this._bound = true;

    const root = document.getElementById('tab-record') || document;
    const byId = (id) => document.getElementById(id);

    this.els = {
      root,
      // Stage video elements, quick actions & HUD
      streamCanvas: byId('streamCanvas'),
      streamImg: byId('streamImg'),
      btnQuickPhoto: byId('btnQuickPhoto'),
      btnQuickRec: byId('btnQuickRec'),
      hudRecBadge: byId('hudRecBadge'),

      // Status boxes
      videoStatusBox: byId('videoStatusBox'),
      tlStatusBox: byId('tlStatusBox'),
      photoStatusBox: null,
      targetHint: null,

      // Target selectors (#recTargetLocal / #recTargetSd radios)
      targetSelect: null,
      targetRadios: [byId('recTargetLocal'), byId('recTargetSd')].filter(Boolean),
      targetButtons: [],

      // Photo controls in #tab-record
      btnTakePhoto: byId('btnTakePhoto'),
      btnBurstPhoto: null,
      photoPrefix: byId('photoPrefix'),
      photoFolder: null,
      photoFlash: byId('photoFlash'),
      photoQuality: byId('photoQuality'),
      photoBurstCount: null,

      // Video controls in #tab-record
      btnStartVideo: byId('btnStartVideo'),
      btnStopVideo: byId('btnStopVideo'),
      btnVideoToggle: null,
      videoFps: byId('videoFps'),
      videoMaxDuration: byId('videoMaxDuration'),
      videoQuality: byId('videoQuality'),
      videoPrefix: byId('videoPrefix'),

      // Timelapse controls in #tab-record
      btnStartTimelapse: byId('btnStartTimelapse'),
      btnStopTimelapse: byId('btnStopTimelapse'),
      btnTlToggle: null,
      tlIntervalMs: byId('tlIntervalMs'),
      tlMaxFrames: byId('tlMaxFrames'),
      tlDuration: byId('tlDurationVal'),
      tlDurationUnit: byId('tlDurationUnit'),
      tlDurationPresets: byId('tlDurationPresets'),
      tlSummaryBanner: byId('tlSummaryBanner'),
      tlOutputFps: byId('tlOutputFps'),
      tlQuality: null,
      tlMode: byId('tlMode'),
      tlCompileMp4: byId('tlCompileMp4'),
      tlFlash: byId('tlFlash'),
      tlPrefix: byId('tlPrefix'),
    };

    // Deduplicate targetRadios
    this.els.targetRadios = Array.from(new Set(this.els.targetRadios));

    // Bind target selectors
    if (this.els.targetSelect) {
      if (this.els.targetSelect.value === 'sd' || this.els.targetSelect.value === 'local') {
        this.target = this.els.targetSelect.value;
      }
      this.els.targetSelect.addEventListener('change', (e) => this.setTarget(e.target.value));
    }

    for (const radio of this.els.targetRadios) {
      radio.addEventListener('change', (e) => {
        if (e.target.checked) this.setTarget(e.target.value);
      });
    }

    for (const btn of this.els.targetButtons) {
      const btnTarget = this._inferButtonTarget(btn);
      if (!btnTarget) continue;
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        this.setTarget(btnTarget);
      });
    }

    // Bind Photo controls
    this.els.btnTakePhoto?.addEventListener('click', (e) => {
      e.preventDefault();
      this.takePhoto();
    });
    this.els.btnBurstPhoto?.addEventListener('click', (e) => {
      e.preventDefault();
      const count = this._readInt(this.els.photoBurstCount, 5, 2, 30);
      this.takePhotoBurst(count);
    });
    this.els.btnQuickPhoto?.addEventListener('click', (e) => {
      e.preventDefault();
      this.takePhoto();
    });

    // Bind Video controls
    this.els.btnStartVideo?.addEventListener('click', (e) => {
      e.preventDefault();
      this.startVideo();
    });
    this.els.btnStopVideo?.addEventListener('click', (e) => {
      e.preventDefault();
      this.stopVideo();
    });
    this.els.btnVideoToggle?.addEventListener('click', (e) => {
      e.preventDefault();
      this.toggleVideo();
    });
    this.els.btnQuickRec?.addEventListener('click', (e) => {
      e.preventDefault();
      this.toggleVideo();
    });

    // Bind Timelapse controls
    this.els.btnStartTimelapse?.addEventListener('click', (e) => {
      e.preventDefault();
      this.startTimelapse();
    });
    this.els.btnStopTimelapse?.addEventListener('click', (e) => {
      e.preventDefault();
      this.stopTimelapse();
    });

    // Live timelapse time-duration calculation & presets
    const syncTlSummary = () => this._updateTimelapseSummary();
    this.els.tlIntervalMs?.addEventListener('input', syncTlSummary);
    this.els.tlDuration?.addEventListener('input', () => {
      this._clearTlPresetHighlight();
      syncTlSummary();
    });
    this.els.tlDurationUnit?.addEventListener('change', () => {
      const unit = Number(this.els.tlDurationUnit.value) || 0;
      if (this.els.tlDuration) {
        this.els.tlDuration.disabled = unit === 0;
      }
      this._clearTlPresetHighlight();
      syncTlSummary();
    });
    this.els.tlOutputFps?.addEventListener('input', syncTlSummary);
    this.els.tlDurationPresets?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dur-unit]');
      if (!btn) return;
      const val = Number(btn.dataset.durVal) || 0;
      const unit = Number(btn.dataset.durUnit) || 0;
      if (this.els.tlDurationUnit) {
        this.els.tlDurationUnit.value = String(unit);
      }
      if (this.els.tlDuration) {
        this.els.tlDuration.disabled = unit === 0;
        if (unit > 0) this.els.tlDuration.value = String(val);
      }
      this.els.tlDurationPresets.querySelectorAll('[data-dur-unit]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      syncTlSummary();
    });
    this._updateTimelapseSummary();
    this.els.btnTlToggle?.addEventListener('click', (e) => {
      e.preventDefault();
      this.toggleTimelapse();
    });

    // Subscribe to EspTransport live state & status events
    if (!this._transportListenersBound && typeof this.transport?.addEventListener === 'function') {
      this._transportListenersBound = true;
      this.transport.addEventListener('state', this._onTransportState);
      this.transport.addEventListener('event', this._onTransportEvent);
    }

    this._syncTargetUI();
    this._renderAll();
    this._ensureTickTimer();

    return this;
  }

  _inferButtonTarget(el) {
    const raw =
      el.dataset?.recTarget ||
      el.dataset?.recordTarget ||
      el.dataset?.target ||
      (el.id && /sd/i.test(el.id) ? 'sd' : el.id && /local/i.test(el.id) ? 'local' : '');
    return raw === 'sd' || raw === 'local' ? raw : null;
  }

  setTarget(target) {
    const normalized = String(target || '').toLowerCase() === 'sd' ? 'sd' : 'local';
    this.target = normalized;
    try {
      localStorage.setItem(STORAGE_KEY_TARGET, normalized);
    } catch {
      // ignore
    }
    this._syncTargetUI();
    this._renderAll();
    return this.target;
  }

  _syncTargetUI() {
    if (this.els.targetSelect && this.els.targetSelect.value !== this.target) {
      this.els.targetSelect.value = this.target;
    }
    for (const radio of this.els.targetRadios || []) {
      radio.checked = radio.value === this.target;
    }
    for (const btn of this.els.targetButtons || []) {
      const t = this._inferButtonTarget(btn);
      if (!t) continue;
      const active = t === this.target;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    if (this.els.targetHint) {
      this.els.targetHint.textContent = this._describeTarget(this.target);
    }
  }

  _describeTarget(target) {
    if (target === 'sd') {
      return this._sdMounted === false
        ? 'SD-карта ESP32 (не смонтирована)'
        : 'SD-карта ESP32 (MJPEG AVI / JPEG)';
    }
    if (this._isBridgeAvailable()) {
      return 'Mac Local Bridge (FFmpeg H.264 MP4)';
    }
    return 'Браузер (Canvas + MediaRecorder / BrowserVault)';
  }

  _shortTargetLabel(activeTarget) {
    if (activeTarget === 'sd') return 'SD';
    if (activeTarget === 'local-bridge') return 'MAC';
    if (activeTarget === 'local-browser') return 'WEB';
    return this.target === 'sd' ? 'SD' : this._isBridgeAvailable() ? 'MAC' : 'WEB';
  }

  // =========================================================================
  // Transport & API Helpers
  // =========================================================================

  _isBridgeAvailable() {
    const t = this.transport;
    if (!t) return false;
    if (typeof t.isBridgeConnected === 'function') return Boolean(t.isBridgeConnected());
    if (typeof t.hasBridge === 'function') return Boolean(t.hasBridge());
    if (typeof t.isBridgeConnected === 'boolean') return t.isBridgeConnected;
    if (typeof t.bridgeConnected === 'boolean') return t.bridgeConnected;
    if (typeof t.getState === 'function') {
      const st = t.getState();
      return st?.mode === 'bridge' && Boolean(st?.bridgeConnected ?? true);
    }
    return t.mode === 'bridge' || t.state?.mode === 'bridge';
  }

  _getBridgeBaseUrl() {
    const t = this.transport;
    const st = typeof t?.getState === 'function' ? t.getState() : null;
    const url = st?.bridgeUrl || t?.bridgeUrl || t?.bridgeBase || DEFAULT_BRIDGE_URL;
    return String(url).replace(/\/+$/, '');
  }

  _getEspBaseUrl() {
    const t = this.transport;
    if (this._isBridgeAvailable()) {
      return `${this._getBridgeBaseUrl()}/esp`;
    }
    const st = typeof t?.getState === 'function' ? t.getState() : null;
    const raw = st?.directUrl || t?.espBase || t?.espUrl || t?.baseUrl || '';
    return String(raw).replace(/\/+$/, '');
  }

  _getSnapshotUrl() {
    const t = this.transport;
    if (typeof t?.getSnapshotUrl === 'function') {
      const u = t.getSnapshotUrl({ cacheBust: true });
      if (u) return u;
    }
    if (t?.snapshotUrl) {
      const sep = t.snapshotUrl.includes('?') ? '&' : '?';
      return `${t.snapshotUrl}${sep}_t=${Date.now()}`;
    }
    if (this._isBridgeAvailable()) {
      return `${this._getBridgeBaseUrl()}/esp-jpg?_t=${Date.now()}`;
    }
    const espBase = this._getEspBaseUrl();
    return espBase ? `${espBase}/api/snapshot?_t=${Date.now()}` : null;
  }

  async _callEsp(method, path, body = undefined) {
    const t = this.transport;
    const reqOpts = { method };
    if (body !== undefined && method !== 'GET') {
      reqOpts.headers = { 'Content-Type': 'application/json' };
      reqOpts.body = JSON.stringify(body);
    }

    if (typeof t?.espJson === 'function') {
      return this._unwrapResponse(await t.espJson(path, reqOpts));
    }
    if (method === 'POST' && typeof t?.espPost === 'function') {
      return this._unwrapResponse(await t.espPost(path, body || {}));
    }
    if (method === 'GET' && typeof t?.espGet === 'function') {
      return this._unwrapResponse(await t.espGet(path));
    }
    if (typeof t?.espFetch === 'function') {
      const res = await t.espFetch(path, reqOpts);
      return this._parseAndCheckResponse(res, 'ESP32');
    }

    const base = this._getEspBaseUrl();
    if (!base) throw new Error('ESP32-CAM не подключена');
    const headers = { 'X-Pair-Token': t?.pairToken || DEFAULT_PAIR_TOKEN, ...(reqOpts.headers || {}) };
    const res = await fetch(`${base}${path}`, { ...reqOpts, headers, mode: 'cors' });
    return this._parseAndCheckResponse(res, 'ESP32');
  }

  async _callBridge(method, path, body = undefined) {
    const t = this.transport;
    const reqOpts = { method };
    if (body !== undefined && method !== 'GET') {
      reqOpts.headers = { 'Content-Type': 'application/json' };
      reqOpts.body = JSON.stringify(body);
    }

    if (typeof t?.bridgeJson === 'function') {
      return this._unwrapResponse(await t.bridgeJson(path, reqOpts));
    }
    if (method === 'POST' && typeof t?.bridgePost === 'function') {
      return this._unwrapResponse(await t.bridgePost(path, body || {}));
    }
    if (method === 'GET' && typeof t?.bridgeGet === 'function') {
      return this._unwrapResponse(await t.bridgeGet(path));
    }
    if (typeof t?.bridgeFetch === 'function') {
      const res = await t.bridgeFetch(path, reqOpts);
      return this._parseAndCheckResponse(res, 'Bridge');
    }

    const base = this._getBridgeBaseUrl();
    const res = await fetch(`${base}${path}`, { ...reqOpts, mode: 'cors' });
    return this._parseAndCheckResponse(res, 'Bridge');
  }

  async _parseAndCheckResponse(res, label) {
    const text = await res.text();
    let data = { ok: res.ok };
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { ok: res.ok, raw: text };
      }
    }
    if (!res.ok || data?.ok === false) {
      throw new Error(data?.error || data?.message || `${label} error (${res.status})`);
    }
    return data;
  }

  _unwrapResponse(data) {
    if (data && data.ok === false) {
      throw new Error(data.error || data.message || 'Операция не выполнена');
    }
    return data || { ok: true };
  }

  // =========================================================================
  // Control Value Readers
  // =========================================================================

  _readInt(el, fallback, min = -Infinity, max = Infinity) {
    if (!el) return fallback;
    const v = parseInt(el.value, 10);
    if (!Number.isFinite(v)) return fallback;
    return Math.min(max, Math.max(min, v));
  }

  _readFloat(el, fallback, min = -Infinity, max = Infinity) {
    if (!el) return fallback;
    const v = parseFloat(el.value);
    if (!Number.isFinite(v)) return fallback;
    return Math.min(max, Math.max(min, v));
  }

  _readBool(el, fallback) {
    if (!el) return fallback;
    if (el.type === 'checkbox' || el.type === 'radio') return Boolean(el.checked);
    return fallback;
  }

  _readPhotoOptions(overrides = {}) {
    const flashEl = this.els.photoFlash;
    const flashEnabled = overrides.flash ?? this._readBool(flashEl, false);
    const flashDuty = flashEnabled ? (parseInt(flashEl?.value, 10) || 180) : 0;
    return {
      folder: overrides.folder || (this.els.photoFolder?.value?.trim() || '/photos'),
      prefix: sanitizePrefix(overrides.prefix ?? this.els.photoPrefix?.value, 'IMG'),
      flash: Boolean(flashEnabled),
      flash_duty: flashDuty,
      quality: overrides.quality ?? this._readInt(this.els.photoQuality, 10, 4, 63),
    };
  }

  _readVideoOptions(overrides = {}) {
    const defaultFps = this.target === 'sd' ? 10 : 15;
    return {
      fps: overrides.fps ?? this._readInt(this.els.videoFps, defaultFps, 1, 30),
      max_duration_s: overrides.max_duration_s ?? this._readInt(this.els.videoMaxDuration, 120, 0, 86400),
      quality: overrides.quality ?? this._readInt(this.els.videoQuality, 12, 4, 63),
      prefix: sanitizePrefix(overrides.prefix ?? this.els.videoPrefix?.value, 'VID'),
    };
  }

  _clearTlPresetHighlight() {
    this.els.tlDurationPresets?.querySelectorAll('[data-dur-unit]').forEach((b) => {
      b.classList.remove('active');
    });
  }

  _updateTimelapseSummary() {
    const banner = this.els.tlSummaryBanner;
    if (!banner) return;
    const opts = this._readTimelapseOptions();
    const intervalSec = (opts.interval_ms / 1000).toFixed(opts.interval_ms % 1000 === 0 ? 0 : 1);
    if (opts.duration_s <= 0) {
      banner.textContent = `Без лимита (∞) · кадр каждые ${intervalSec} с · стоп вручную`;
      return;
    }
    const durLabel = this._formatHumanDuration(opts.duration_s);
    const outSec = opts.max_frames / Math.max(1, opts.output_fps);
    const outLabel = outSec >= 60 ? formatDuration(Math.round(outSec)) : `${outSec.toFixed(1)} с`;
    banner.textContent = `${durLabel} · ~${opts.max_frames} кадр. · видео ~${outLabel} (${opts.output_fps} FPS)`;
  }

  _formatHumanDuration(totalSec) {
    const s = Math.max(0, Math.round(Number(totalSec) || 0));
    if (s === 0) return '∞';
    if (s % 3600 === 0) return `${s / 3600} ч`;
    if (s >= 3600) {
      const h = Math.floor(s / 3600);
      const m = Math.round((s % 3600) / 60);
      return m > 0 ? `${h} ч ${m} мин` : `${h} ч`;
    }
    if (s % 60 === 0) return `${s / 60} мин`;
    if (s >= 60) {
      const m = Math.floor(s / 60);
      const r = s % 60;
      return `${m} мин ${r} с`;
    }
    return `${s} с`;
  }

  _readTimelapseOptions(overrides = {}) {
    let intervalMs = overrides.interval_ms;
    if (intervalMs == null) {
      const el = this.els.tlIntervalMs;
      if (el) {
        const unitAttr = (el.dataset?.unit || '').toLowerCase();
        if (unitAttr === 's' || unitAttr === 'sec') {
          const sec = this._readFloat(el, 5, 0.5, 3600);
          intervalMs = Math.round(sec * 1000);
        } else {
          const raw = this._readFloat(el, 5000, 0.2, 86400000);
          const isMs =
            /ms$/i.test(el.id || '') ||
            unitAttr === 'ms' ||
            Number(el.min) >= 100 ||
            raw >= 250;
          intervalMs = Math.round(isMs ? raw : raw * 1000);
        }
      } else {
        intervalMs = 5000;
      }
    }
    intervalMs = Math.max(500, Math.round(intervalMs));

    // Read duration in seconds from time value + unit selector (or fallback to legacy tlMaxFrames)
    let durationS = overrides.duration_s;
    if (durationS == null) {
      if (this.els.tlDurationUnit) {
        const unitSec = Number(this.els.tlDurationUnit.value) || 0;
        if (unitSec <= 0) {
          durationS = 0; // Unlimited (∞)
        } else {
          const val = this._readFloat(this.els.tlDuration, 10, 1, 10080);
          durationS = Math.min(604800, Math.max(1, Math.round(val * unitSec)));
        }
      } else if (this.els.tlDuration) {
        durationS = this._readInt(this.els.tlDuration, 600, 0, 604800);
      } else {
        durationS = 0;
      }
    }

    let maxFrames = overrides.max_frames;
    if (maxFrames == null) {
      if (this.els.tlDurationUnit) {
        maxFrames = durationS > 0
          ? Math.min(100000, Math.max(2, Math.ceil((durationS * 1000) / intervalMs)))
          : 0;
      } else {
        maxFrames = this._readInt(this.els.tlMaxFrames, 120, 0, 100000);
      }
    }

    const flashEl = this.els.tlFlash;
    const flashEnabled = overrides.flash ?? this._readBool(flashEl, false);

    return {
      interval_ms: intervalMs,
      max_frames: maxFrames,
      duration_s: durationS,
      output_fps: overrides.output_fps ?? this._readInt(this.els.tlOutputFps, 24, 1, 60),
      quality: overrides.quality ?? this._readInt(this.els.tlQuality, 10, 4, 63),
      mode: overrides.mode ?? (this.els.tlMode?.value || 'frames'),
      compile_mp4: overrides.compile_mp4 ?? this._readBool(this.els.tlCompileMp4, true),
      flash: Boolean(flashEnabled),
      prefix: sanitizePrefix(overrides.prefix ?? this.els.tlPrefix?.value, 'TL'),
    };
  }

  // =========================================================================
  // PHOTO CAPTURE
  // =========================================================================

  async takePhoto(overrides = {}) {
    if (this._photoBusy) return null;
    this._photoBusy = true;
    this.photo.error = '';
    this._setPhotoButtonsBusy(true);

    const opts = this._readPhotoOptions(overrides);
    const target = overrides.target || this.target;

    try {
      let result;
      if (target === 'sd') {
        result = await this._callEsp('POST', '/api/record/photo', {
          folder: opts.folder,
          prefix: opts.prefix,
          flash: opts.flash,
          quality: opts.quality,
        });
        const savedPath = result?.path || result?.file || `${opts.folder}/${opts.prefix}_${makeTimestamp()}.jpg`;
        this.photo.lastSaved = savedPath;
        this.photo.lastTarget = 'SD';
        this.photo.count += 1;
        this._notify(`Фото сохранено на SD: ${basename(savedPath)}`, 'success');
      } else if (this._isBridgeAvailable()) {
        result = await this._callBridge('POST', '/local/record/photo', {
          folder: opts.folder.replace(/^\/+/, '') || 'photos',
          prefix: opts.prefix,
        });
        const savedPath = result?.file || result?.path || result?.name || `photos/${opts.prefix}_${makeTimestamp()}.jpg`;
        this.photo.lastSaved = savedPath;
        this.photo.lastTarget = 'Mac';
        this.photo.count += 1;
        this._notify(`Фото сохранено на Mac: ${basename(savedPath)}`, 'success');
      } else {
        result = await this._takeBrowserPhoto(opts);
        this.photo.lastSaved = result.path;
        this.photo.lastTarget = 'BrowserVault';
        this.photo.count += 1;
        this._notify(`Фото сохранено в BrowserVault: ${result.name}`, 'success');
      }

      this._flashShutterUI();
      this._emitSavedEvent('photo', target, result);
      await this._refreshFinder();
      return result;
    } catch (err) {
      const msg = err?.message || 'Не удалось сделать снимок';
      this.photo.error = msg;
      this._notify(`Ошибка снимка: ${msg}`, 'error');
      return null;
    } finally {
      this._photoBusy = false;
      this._setPhotoButtonsBusy(false);
      this._renderPhotoStatus();
    }
  }

  async takePhotoBurst(count = 5, delayMs = 350) {
    const total = Math.max(2, Math.min(30, Number(count) || 5));
    this._notify(`Серийная съёмка: ${total} кадров...`, 'info');
    let saved = 0;
    for (let i = 0; i < total; i++) {
      const res = await this.takePhoto();
      if (res) saved++;
      if (i < total - 1) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    this._notify(`Серия завершена: ${saved}/${total}`, saved > 0 ? 'success' : 'error');
    return saved;
  }

  async _takeBrowserPhoto(opts) {
    const blob = await this._captureBrowserJpegBlob(opts.quality);
    const folder = opts.folder.startsWith('/') ? opts.folder : `/${opts.folder || 'photos'}`;
    const name = `${opts.prefix}_${makeTimestamp()}.jpg`;
    const fullPath = `${folder.replace(/\/+$/, '')}/${name}`;

    await this._saveToBrowserVault(folder, name, blob, {
      mime: 'image/jpeg',
      source: 'browser-photo',
    });

    return { ok: true, path: fullPath, name, size: blob.size, target: 'browser' };
  }

  // =========================================================================
  // VIDEO RECORDING
  // =========================================================================

  async toggleVideo(overrides = {}) {
    if (this.video.active) {
      return this.stopVideo();
    }
    return this.startVideo(overrides);
  }

  async startVideo(overrides = {}) {
    if (this.video.active) {
      this._notify('Запись видео уже идёт', 'info');
      return null;
    }

    const opts = this._readVideoOptions(overrides);
    const target = overrides.target || this.target;
    this.video.error = '';

    try {
      if (target === 'sd') {
        const res = await this._callEsp('POST', '/api/record/video/start', {
          fps: opts.fps,
          max_duration_s: opts.max_duration_s,
          quality: opts.quality,
          prefix: opts.prefix,
        });
        this.video.active = true;
        this.video.activeTarget = 'sd';
        this.video.startedAt = Date.now();
        this.video.elapsed_s = 0;
        this.video.frames = 0;
        this.video.bytes = 0;
        this.video.fps = opts.fps;
        this.video.maxDuration_s = opts.max_duration_s;
        this.video.file = res?.file || res?.path || `/videos/${opts.prefix}_${makeTimestamp()}.avi`;
        this._notify(`Запись AVI на SD запущена (${opts.fps} FPS)`, 'success');
      } else if (this._isBridgeAvailable()) {
        const res = await this._callBridge('POST', '/local/record/video/start', {
          fps: opts.fps,
          max_duration_s: opts.max_duration_s,
          prefix: opts.prefix,
          quality: opts.quality,
        });
        this.video.active = true;
        this.video.activeTarget = 'local-bridge';
        this.video.startedAt = Date.now();
        this.video.elapsed_s = 0;
        this.video.frames = 0;
        this.video.bytes = 0;
        this.video.fps = opts.fps;
        this.video.maxDuration_s = opts.max_duration_s;
        this.video.file = res?.file || res?.name || res?.path || `videos/${opts.prefix}_${makeTimestamp()}.mp4`;
        this._startBridgeStatusPolling();
        this._notify(`Запись MP4 на Mac запущена (${opts.fps} FPS)`, 'success');
      } else {
        await this._startBrowserVideo(opts);
        this._notify(`Запись видео в браузере запущена (${opts.fps} FPS)`, 'success');
      }

      this._ensureTickTimer();
      this._renderAll();
      this._notifyRecordingChange({ kind: 'video', target: this.video.activeTarget, active: true, file: this.video.file });
      return { ok: true, target: this.video.activeTarget, file: this.video.file };
    } catch (err) {
      const msg = err?.message || 'Не удалось начать запись видео';
      this.video.error = msg;
      this.video.active = false;
      this.video.activeTarget = null;
      this._renderAll();
      this._notify(`Ошибка записи видео: ${msg}`, 'error');
      return null;
    }
  }

  async stopVideo() {
    if (!this.video.active || this.video.stopping) return null;
    this.video.stopping = true;
    const activeTarget = this.video.activeTarget;
    this._renderVideoStatus();

    try {
      let res = null;
      if (activeTarget === 'sd') {
        res = await this._callEsp('POST', '/api/record/video/stop', {});
        const saved = res?.file || res?.path || this.video.file;
        this.video.lastSaved = saved;
        this._notify(`Видео сохранено на SD: ${basename(saved)}`, 'success');
      } else if (activeTarget === 'local-bridge') {
        res = await this._callBridge('POST', '/local/record/video/stop', {});
        const saved = res?.file || res?.name || res?.path || this.video.file;
        this.video.lastSaved = saved;
        this._notify(`Видео сохранено на Mac: ${basename(saved)}`, 'success');
      } else if (activeTarget === 'local-browser') {
        res = await this._stopBrowserVideo();
        if (res?.name) {
          this.video.lastSaved = res.path;
          this._notify(`Видео сохранено в BrowserVault: ${res.name} (${formatBytes(res.size)})`, 'success');
        }
      }

      this.video.active = false;
      this.video.activeTarget = null;
      this.video.stopping = false;
      this._stopBridgeStatusPollingIfIdle();
      this._renderAll();
      this._emitSavedEvent('video', activeTarget, res);
      await this._refreshFinder();
      return res;
    } catch (err) {
      const msg = err?.message || 'Ошибка остановки записи';
      this.video.error = msg;
      this.video.stopping = false;
      this.video.active = false;
      this.video.activeTarget = null;
      this._stopBridgeStatusPollingIfIdle();
      this._renderAll();
      this._notify(`Ошибка остановки видео: ${msg}`, 'error');
      return null;
    }
  }

  async _startBrowserVideo(opts) {
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('MediaRecorder не поддерживается этим браузером');
    }

    const probe = await this._probeBrowserFrameSource();
    const canvas = document.createElement('canvas');
    canvas.width = probe.width;
    canvas.height = probe.height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas 2D недоступен');

    // Draw initial frame
    if (probe.firstBitmap) {
      ctx.drawImage(probe.firstBitmap, 0, 0, probe.width, probe.height);
      probe.firstBitmap.close?.();
    } else if (probe.sourceMode === 'canvas' && probe.canvasEl) {
      ctx.drawImage(probe.canvasEl, 0, 0, probe.width, probe.height);
    } else if (probe.sourceMode === 'img' && probe.imgEl) {
      ctx.drawImage(probe.imgEl, 0, 0, probe.width, probe.height);
    }

    const { mimeType, ext } = pickSupportedVideoMime();
    const stream = canvas.captureStream(opts.fps);
    const recorderOpts = { videoBitsPerSecond: 2_500_000 };
    if (mimeType) recorderOpts.mimeType = mimeType;

    const recorder = new MediaRecorder(stream, recorderOpts);
    const chunks = [];

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        chunks.push(ev.data);
        this.video.bytes += ev.data.size;
      }
    };

    const filename = `${opts.prefix}_${makeTimestamp()}.${ext}`;
    this._brVideo = {
      canvas,
      ctx,
      stream,
      recorder,
      chunks,
      pumpTimer: null,
      pumping: false,
      sourceMode: probe.sourceMode,
      ext,
      mimeType: recorder.mimeType || mimeType || 'video/webm',
      prefix: opts.prefix,
      folder: '/videos',
      filename,
      stopResolver: null,
    };

    recorder.onstop = () => {
      if (this._brVideo.stopResolver) {
        const resolve = this._brVideo.stopResolver;
        this._brVideo.stopResolver = null;
        resolve();
      }
    };

    recorder.start(1000);

    this.video.active = true;
    this.video.activeTarget = 'local-browser';
    this.video.startedAt = Date.now();
    this.video.elapsed_s = 0;
    this.video.frames = 1;
    this.video.bytes = 0;
    this.video.fps = opts.fps;
    this.video.maxDuration_s = opts.max_duration_s;
    this.video.file = `/videos/${filename}`;

    const frameIntervalMs = Math.max(33, Math.round(1000 / opts.fps));
    this._brVideo.pumpTimer = setInterval(() => {
      this._pumpBrowserVideoFrame();
    }, frameIntervalMs);
  }

  async _pumpBrowserVideoFrame() {
    if (!this.video.active || this.video.activeTarget !== 'local-browser' || this._brVideo.pumping) {
      return;
    }

    const elapsed = (Date.now() - this.video.startedAt) / 1000;
    if (this.video.maxDuration_s > 0 && elapsed >= this.video.maxDuration_s) {
      this.stopVideo();
      return;
    }

    this._brVideo.pumping = true;
    try {
      const { canvas, ctx } = this._brVideo;
      if (!canvas || !ctx) return;

      // 1. Prefer live #streamCanvas (zero-copy untainted surface from StreamEngine)
      const stageCanvas = this._getActiveStreamCanvas();
      if (stageCanvas) {
        ctx.drawImage(stageCanvas, 0, 0, canvas.width, canvas.height);
        this.video.frames += 1;
        this._brVideo.sourceMode = 'canvas';
        return;
      }

      // 2. Try #streamImg if not tainted
      if (this._brVideo.sourceMode !== 'fetch') {
        const imgEl = this._getActiveStreamImg();
        if (imgEl) {
          try {
            ctx.drawImage(imgEl, 0, 0, canvas.width, canvas.height);
            this.video.frames += 1;
            return;
          } catch {
            // Tainted canvas -> switch seamlessly to CORS snapshot fetch
            this._brVideo.sourceMode = 'fetch';
          }
        }
      }

      // 3. Fallback: CORS snapshot fetch
      const snapUrl = this._getSnapshotUrl();
      if (snapUrl) {
        const res = await fetch(snapUrl, { mode: 'cors', cache: 'no-store' });
        if (res.ok) {
          const blob = await res.blob();
          const bitmap = await this._blobToBitmap(blob);
          if (bitmap) {
            ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            bitmap.close?.();
            this.video.frames += 1;
          }
        }
      }
    } catch {
      // Keep recording alive across occasional transient frame drops
    } finally {
      this._brVideo.pumping = false;
    }
  }

  async _stopBrowserVideo() {
    const bv = this._brVideo;
    if (bv.pumpTimer) {
      clearInterval(bv.pumpTimer);
      bv.pumpTimer = null;
    }

    if (bv.recorder && bv.recorder.state !== 'inactive') {
      await new Promise((resolve) => {
        bv.stopResolver = resolve;
        try {
          bv.recorder.stop();
        } catch {
          resolve();
        }
        setTimeout(resolve, 2500);
      });
    }

    if (bv.stream) {
      bv.stream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // ignore
        }
      });
    }

    const blob = new Blob(bv.chunks || [], { type: bv.mimeType || 'video/webm' });
    const name = bv.filename || `${bv.prefix || 'VID'}_${makeTimestamp()}.${bv.ext || 'webm'}`;
    const folder = bv.folder || '/videos';
    const fullPath = `${folder}/${name}`;

    // Release buffers
    bv.chunks = [];
    bv.recorder = null;
    bv.stream = null;
    bv.canvas = null;
    bv.ctx = null;

    if (blob.size > 0) {
      await this._saveToBrowserVault(folder, name, blob, {
        mime: blob.type,
        frames: this.video.frames,
        duration_s: Math.round((Date.now() - this.video.startedAt) / 1000),
        source: 'browser-video',
      });
    }

    return { ok: true, path: fullPath, name, size: blob.size, target: 'browser' };
  }

  // =========================================================================
  // TIMELAPSE RECORDING
  // =========================================================================

  async toggleTimelapse(overrides = {}) {
    if (this.timelapse.active) {
      return this.stopTimelapse();
    }
    return this.startTimelapse(overrides);
  }

  async startTimelapse(overrides = {}) {
    if (this.timelapse.active) {
      this._notify('Таймлапс уже запущен', 'info');
      return null;
    }

    const opts = this._readTimelapseOptions(overrides);
    const target = overrides.target || this.target;
    this.timelapse.error = '';

    try {
      if (target === 'sd') {
        const res = await this._callEsp('POST', '/api/record/timelapse/start', {
          interval_ms: opts.interval_ms,
          max_frames: opts.max_frames,
          duration_s: opts.duration_s,
          quality: opts.quality,
          mode: opts.mode === 'mp4' ? 'frames' : opts.mode,
          prefix: opts.prefix,
          flash: opts.flash,
        });
        this.timelapse.active = true;
        this.timelapse.activeTarget = 'sd';
        this.timelapse.compiling = false;
        this.timelapse.startedAt = Date.now();
        this.timelapse.elapsed_s = 0;
        this.timelapse.count = 0;
        this.timelapse.maxFrames = opts.max_frames;
        this.timelapse.duration_s = opts.duration_s;
        this.timelapse.interval_ms = opts.interval_ms;
        this.timelapse.mode = opts.mode;
        this.timelapse.file = res?.folder || res?.path || res?.file || `/timelapses/${opts.prefix}_${makeTimestamp()}`;
        this._notify(`SD таймлапс запущен (интервал ${(opts.interval_ms / 1000).toFixed(1)} с)`, 'success');
      } else if (this._isBridgeAvailable()) {
        const shouldCompile = Boolean(opts.compile_mp4) || opts.mode === 'mp4';
        const res = await this._callBridge('POST', '/local/record/timelapse/start', {
          interval_ms: opts.interval_ms,
          max_frames: opts.max_frames,
          output_fps: opts.output_fps,
          compile_mp4: shouldCompile,
          prefix: opts.prefix,
        });
        this.timelapse.active = true;
        this.timelapse.activeTarget = 'local-bridge';
        this.timelapse.compiling = false;
        this.timelapse.startedAt = Date.now();
        this.timelapse.elapsed_s = 0;
        this.timelapse.count = 0;
        this.timelapse.maxFrames = opts.max_frames;
        this.timelapse.duration_s = opts.duration_s;
        this.timelapse.interval_ms = opts.interval_ms;
        this.timelapse.outputFps = opts.output_fps;
        this.timelapse.compileMp4 = shouldCompile;
        this.timelapse.file = res?.dir || res?.folder || res?.path || res?.file || `timelapses/${opts.prefix}_${makeTimestamp()}`;
        this._startBridgeStatusPolling();
        this._notify(`Mac таймлапс запущен (интервал ${(opts.interval_ms / 1000).toFixed(1)} с)`, 'success');
      } else {
        await this._startBrowserTimelapse(opts);
        this._notify(`Браузерный таймлапс запущен (интервал ${(opts.interval_ms / 1000).toFixed(1)} с)`, 'success');
      }

      this._ensureTickTimer();
      this._renderAll();
      this._notifyRecordingChange({ kind: 'timelapse', target: this.timelapse.activeTarget, active: true, file: this.timelapse.file });
      return { ok: true, target: this.timelapse.activeTarget };
    } catch (err) {
      const msg = err?.message || 'Не удалось запустить таймлапс';
      this.timelapse.error = msg;
      this.timelapse.active = false;
      this.timelapse.activeTarget = null;
      this._renderAll();
      this._notify(`Ошибка таймлапса: ${msg}`, 'error');
      return null;
    }
  }

  async stopTimelapse() {
    if (!this.timelapse.active || this.timelapse.stopping) return null;
    this.timelapse.stopping = true;
    const activeTarget = this.timelapse.activeTarget;
    this._renderTimelapseStatus();

    try {
      let res = null;
      if (activeTarget === 'sd') {
        res = await this._callEsp('POST', '/api/record/timelapse/stop', {});
        const saved = res?.path || res?.file || res?.folder || this.timelapse.file;
        this.timelapse.lastSaved = saved;
        this._notify(`SD таймлапс остановлен (${this.timelapse.count} кадров)`, 'success');
      } else if (activeTarget === 'local-bridge') {
        if (this.timelapse.compileMp4) {
          this.timelapse.compiling = true;
          this._renderTimelapseStatus();
        }
        res = await this._callBridge('POST', '/local/record/timelapse/stop', {});
        const saved = res?.file || res?.mp4 || res?.dir || res?.path || this.timelapse.file;
        this.timelapse.lastSaved = saved;
        this._notify(`Mac таймлапс завершён: ${basename(saved)}`, 'success');
      } else if (activeTarget === 'local-browser') {
        res = await this._stopBrowserTimelapse();
        if (res?.path) {
          this.timelapse.lastSaved = res.path;
          this._notify(
            res.compiled
              ? `Таймлапс собран в BrowserVault: ${res.name} (${formatBytes(res.size)})`
              : `Таймлапс сохранён в BrowserVault (${res.frames} кадров)`,
            'success'
          );
        }
      }

      this.timelapse.active = false;
      this.timelapse.activeTarget = null;
      this.timelapse.compiling = false;
      this.timelapse.stopping = false;
      this._stopBridgeStatusPollingIfIdle();
      this._renderAll();
      this._emitSavedEvent('timelapse', activeTarget, res);
      await this._refreshFinder();
      return res;
    } catch (err) {
      const msg = err?.message || 'Ошибка остановки таймлапса';
      this.timelapse.error = msg;
      this.timelapse.active = false;
      this.timelapse.activeTarget = null;
      this.timelapse.compiling = false;
      this.timelapse.stopping = false;
      this._stopBridgeStatusPollingIfIdle();
      this._renderAll();
      this._notify(`Ошибка остановки таймлапса: ${msg}`, 'error');
      return null;
    }
  }

  async _startBrowserTimelapse(opts) {
    const stamp = makeTimestamp();
    const sessionFolder = `/timelapses/${opts.prefix}_${stamp}`;
    const shouldCompile = Boolean(opts.compile_mp4) || opts.mode === 'mp4';

    this._brTl = {
      timer: null,
      capturing: false,
      cancelled: false,
      frames: [],
      sessionFolder,
      prefix: opts.prefix,
      compileVideo: shouldCompile,
      outputFps: opts.output_fps,
      interval_ms: opts.interval_ms,
      maxFrames: opts.max_frames,
      duration_s: opts.duration_s,
      quality: opts.quality,
    };

    this.timelapse.active = true;
    this.timelapse.activeTarget = 'local-browser';
    this.timelapse.compiling = false;
    this.timelapse.startedAt = Date.now();
    this.timelapse.elapsed_s = 0;
    this.timelapse.count = 0;
    this.timelapse.maxFrames = opts.max_frames;
    this.timelapse.duration_s = opts.duration_s;
    this.timelapse.interval_ms = opts.interval_ms;
    this.timelapse.outputFps = opts.output_fps;
    this.timelapse.compileMp4 = shouldCompile;
    this.timelapse.file = sessionFolder;

    // Capture frame #1 immediately, then schedule subsequent ticks cleanly without overlap
    await this._captureBrowserTimelapseStep();
    if (this.timelapse.active && !this._brTl.cancelled) {
      this._scheduleNextBrowserTlStep();
    }
  }

  _scheduleNextBrowserTlStep() {
    if (this._brTl.timer) clearTimeout(this._brTl.timer);
    if (!this.timelapse.active || this.timelapse.activeTarget !== 'local-browser' || this._brTl.cancelled) {
      return;
    }
    this._brTl.timer = setTimeout(async () => {
      await this._captureBrowserTimelapseStep();
      if (this.timelapse.active && !this._brTl.cancelled) {
        this._scheduleNextBrowserTlStep();
      }
    }, this._brTl.interval_ms);
  }

  async _captureBrowserTimelapseStep() {
    if (this._brTl.capturing || !this.timelapse.active || this._brTl.cancelled) return;
    this._brTl.capturing = true;

    try {
      const blob = await this._captureBrowserJpegBlob(this._brTl.quality || 10);
      const idx = this.timelapse.count + 1;
      const frameName = `${this._brTl.prefix}_${String(idx).padStart(4, '0')}.jpg`;

      if (this._brTl.compileVideo && this._brTl.frames.length < MAX_BROWSER_TL_COMPILE_FRAMES) {
        this._brTl.frames.push({ blob, name: frameName, ts: Date.now() });
      } else {
        await this._saveToBrowserVault(this._brTl.sessionFolder, frameName, blob, {
          mime: 'image/jpeg',
          source: 'browser-timelapse-frame',
        });
      }

      this.timelapse.count = idx;
      this._renderTimelapseStatus();
      this._renderHudBadge();

      const elapsed = (Date.now() - this.timelapse.startedAt) / 1000;
      const hitMaxFrames = this._brTl.maxFrames > 0 && idx >= this._brTl.maxFrames;
      const hitDuration = this._brTl.duration_s > 0 && elapsed >= this._brTl.duration_s;

      if (hitMaxFrames || hitDuration) {
        this._brTl.capturing = false;
        await this.stopTimelapse();
        return;
      }
    } catch (err) {
      this.timelapse.error = err?.message || 'Сбой захвата кадра';
      this._renderTimelapseStatus();
    } finally {
      this._brTl.capturing = false;
    }
  }

  async _stopBrowserTimelapse() {
    this._brTl.cancelled = true;
    if (this._brTl.timer) {
      clearTimeout(this._brTl.timer);
      this._brTl.timer = null;
    }

    const frames = this._brTl.frames || [];
    const totalCount = this.timelapse.count;

    if (this._brTl.compileVideo && frames.length >= 2 && typeof MediaRecorder !== 'undefined') {
      this.timelapse.compiling = true;
      this._renderTimelapseStatus();

      try {
        const compiled = await this._compileFramesToVideo(frames, this._brTl.outputFps, this._brTl.prefix);
        this._brTl.frames = [];
        return {
          ok: true,
          compiled: true,
          path: compiled.path,
          name: compiled.name,
          size: compiled.size,
          frames: frames.length,
          target: 'browser',
        };
      } catch (err) {
        this._notify(`Сборка видео не удалась (${err.message}); сохраняю кадры`, 'warning');
        for (const f of frames) {
          await this._saveToBrowserVault(this._brTl.sessionFolder, f.name, f.blob, {
            mime: 'image/jpeg',
            source: 'browser-timelapse-frame',
          });
        }
        this._brTl.frames = [];
        return { ok: true, compiled: false, path: this._brTl.sessionFolder, frames: totalCount, target: 'browser' };
      }
    }

    for (const f of frames) {
      await this._saveToBrowserVault(this._brTl.sessionFolder, f.name, f.blob, {
        mime: 'image/jpeg',
        source: 'browser-timelapse-frame',
      });
    }
    this._brTl.frames = [];

    return {
      ok: true,
      compiled: false,
      path: this._brTl.sessionFolder,
      frames: totalCount,
      target: 'browser',
    };
  }

  async _compileFramesToVideo(frames, fps = 24, prefix = 'TL') {
    const firstBitmap = await this._blobToBitmap(frames[0].blob);
    if (!firstBitmap) throw new Error('Не удалось декодировать кадры таймлапса');

    const width = firstBitmap.width || 800;
    const height = firstBitmap.height || 600;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.drawImage(firstBitmap, 0, 0, width, height);
    firstBitmap.close?.();

    const safeFps = Math.max(1, Math.min(60, Number(fps) || 24));
    const frameDelayMs = Math.max(16, Math.round(1000 / safeFps));
    const { mimeType, ext } = pickSupportedVideoMime();

    const stream = canvas.captureStream(safeFps);
    const recorderOpts = { videoBitsPerSecond: 3_000_000 };
    if (mimeType) recorderOpts.mimeType = mimeType;

    const recorder = new MediaRecorder(stream, recorderOpts);
    const chunks = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };

    const donePromise = new Promise((resolve) => {
      recorder.onstop = resolve;
    });

    recorder.start(500);

    for (let i = 0; i < frames.length; i++) {
      const bmp = await this._blobToBitmap(frames[i].blob);
      if (bmp) {
        ctx.drawImage(bmp, 0, 0, width, height);
        bmp.close?.();
      }
      await new Promise((r) => setTimeout(r, frameDelayMs));
    }

    recorder.stop();
    await donePromise;
    stream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        // ignore
      }
    });

    const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || 'video/webm' });
    const name = `${prefix}_${makeTimestamp()}.${ext}`;
    const folder = '/timelapses';
    const path = `${folder}/${name}`;

    await this._saveToBrowserVault(folder, name, blob, {
      mime: blob.type,
      frames: frames.length,
      fps: safeFps,
      source: 'browser-timelapse-video',
    });

    return { path, name, size: blob.size };
  }

  // =========================================================================
  // Browser Frame Capture & BrowserVault Storage
  // =========================================================================

  _getActiveStreamCanvas() {
    const el = this.els.streamCanvas || document.getElementById('streamCanvas');
    if (el && !el.classList.contains('hidden') && el.width > 0 && el.height > 0) {
      return el;
    }
    return null;
  }

  _getActiveStreamImg() {
    const el =
      this.opts.streamImg ||
      this.els.streamImg ||
      document.getElementById('streamImg') ||
      document.querySelector('#videoStage img');
    if (el && !el.classList.contains('hidden') && el.complete && el.naturalWidth > 0 && el.naturalHeight > 0) {
      return el;
    }
    return null;
  }

  async _probeBrowserFrameSource() {
    // 1. Zero-copy untainted #streamCanvas from StreamEngine
    const canvasEl = this._getActiveStreamCanvas();
    if (canvasEl) {
      return {
        width: canvasEl.width,
        height: canvasEl.height,
        sourceMode: 'canvas',
        canvasEl,
        imgEl: null,
        firstBitmap: null,
      };
    }

    // 2. Live #streamImg (verify not CORS-tainted)
    const imgEl = this._getActiveStreamImg();
    if (imgEl) {
      const testCanvas = document.createElement('canvas');
      testCanvas.width = 4;
      testCanvas.height = 4;
      const tctx = testCanvas.getContext('2d');
      try {
        tctx.drawImage(imgEl, 0, 0, 4, 4);
        testCanvas.toDataURL('image/jpeg', 0.1);
        return {
          width: imgEl.naturalWidth,
          height: imgEl.naturalHeight,
          sourceMode: 'img',
          canvasEl: null,
          imgEl,
          firstBitmap: null,
        };
      } catch {
        // Fall through to CORS snapshot fetch
      }
    }

    // 3. Snapshot fetch fallback
    const snapUrl = this._getSnapshotUrl();
    if (snapUrl) {
      const res = await fetch(snapUrl, { mode: 'cors', cache: 'no-store' });
      if (res.ok) {
        const blob = await res.blob();
        const bitmap = await this._blobToBitmap(blob);
        if (bitmap) {
          return {
            width: bitmap.width || 800,
            height: bitmap.height || 600,
            sourceMode: 'fetch',
            canvasEl: null,
            imgEl: null,
            firstBitmap: bitmap,
          };
        }
      }
    }

    throw new Error('Нет активного видеопотока для записи в браузере');
  }

  async _captureBrowserJpegBlob(espQuality = 10) {
    // 1. Prefer full-quality raw JPEG directly from ESP32 / Bridge snapshot endpoint
    const snapUrl = this._getSnapshotUrl();
    if (snapUrl) {
      try {
        const res = await fetch(snapUrl, { mode: 'cors', cache: 'no-store' });
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size > 256) return blob;
        }
      } catch {
        // Fall through to canvas capture
      }
    }

    // Map ESP32 JPEG quality (4 best .. 63 worst) -> Canvas quality (0.95 .. 0.55)
    const q = Math.max(0.55, Math.min(0.95, 1.0 - (Number(espQuality) || 10) / 100));

    // 2. Capture directly from active #streamCanvas
    const stageCanvas = this._getActiveStreamCanvas();
    if (stageCanvas) {
      return await new Promise((resolve, reject) => {
        stageCanvas.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new Error('Canvas JPEG export failed'))),
          'image/jpeg',
          q
        );
      });
    }

    // 3. Capture from active #streamImg via offscreen canvas
    const imgEl = this._getActiveStreamImg();
    if (!imgEl) {
      throw new Error('Нет доступного кадра камеры для снимка');
    }

    const canvas = document.createElement('canvas');
    canvas.width = imgEl.naturalWidth;
    canvas.height = imgEl.naturalHeight;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.drawImage(imgEl, 0, 0, canvas.width, canvas.height);

    return await new Promise((resolve, reject) => {
      try {
        canvas.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new Error('Canvas JPEG export failed'))),
          'image/jpeg',
          q
        );
      } catch (err) {
        reject(new Error(`Захват Canvas заблокирован CORS (${err?.message || ''})`));
      }
    });
  }

  async _blobToBitmap(blob) {
    if (typeof createImageBitmap === 'function') {
      try {
        return await createImageBitmap(blob);
      } catch {
        // fallback to HTMLImageElement
      }
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Ошибка декодирования кадра JPEG'));
      };
      img.src = url;
    });
  }

  _getVault() {
    if (this.finder?.vault) return this.finder.vault;
    if (!this._vault) {
      this._vault = new BrowserVault();
    }
    return this._vault;
  }

  async _saveToBrowserVault(folder, filename, blob, meta = {}) {
    const vault = this._getVault();
    const normFolder = folder.startsWith('/') ? folder.replace(/\/+$/, '') : `/${folder.replace(/\/+$/, '')}`;
    if (typeof vault.saveFile === 'function') {
      return await vault.saveFile(normFolder, filename, blob, meta);
    }
    return await vault.save(`${normFolder}/${filename}`, blob, meta);
  }

  // =========================================================================
  // Live Status Synchronization (ESP32 SD + Mac Bridge)
  // =========================================================================

  onStatus(espStatus, localStatus = null) {
    return this.updateFromStatus(espStatus, localStatus);
  }

  syncStatus(espStatus, localStatus = null) {
    return this.updateFromStatus(espStatus, localStatus);
  }

  updateFromStatus(espStatus = null, localStatus = null) {
    let shouldRefreshFinder = false;

    if (espStatus && espStatus.sd) {
      const sd = espStatus.sd;
      this._sdMounted = Boolean(sd.mounted);

      // Sync SD Video
      if (!this.video.active || this.video.activeTarget === 'sd') {
        const wasSdRec = this.video.active && this.video.activeTarget === 'sd';
        const isSdRec = Boolean(sd.recording);
        if (isSdRec) {
          this.video.active = true;
          this.video.activeTarget = 'sd';
          this.video.file = sd.record_file || this.video.file;
          this.video.frames = Number(sd.record_frames) || this.video.frames;
          this.video.elapsed_s = Number(sd.record_elapsed_s) || this.video.elapsed_s;
          if (!this.video.startedAt) {
            this.video.startedAt = Date.now() - this.video.elapsed_s * 1000;
          }
        } else if (wasSdRec && !this.video.stopping) {
          this.video.active = false;
          this.video.activeTarget = null;
          this.video.lastSaved = sd.record_file || this.video.file;
          this._notify(`SD видео завершено: ${basename(this.video.lastSaved)}`, 'success');
          shouldRefreshFinder = true;
        }
      }

      // Sync SD Timelapse
      if (!this.timelapse.active || this.timelapse.activeTarget === 'sd') {
        const wasSdTl = this.timelapse.active && this.timelapse.activeTarget === 'sd';
        const isSdTl = Boolean(sd.timelapse_active);
        if (isSdTl) {
          this.timelapse.active = true;
          this.timelapse.activeTarget = 'sd';
          this.timelapse.count = Number(sd.timelapse_count) || 0;
          this.timelapse.maxFrames = Number(sd.timelapse_target) || this.timelapse.maxFrames;
          this.timelapse.interval_ms = Number(sd.timelapse_interval_ms) || this.timelapse.interval_ms;
          if (!this.timelapse.startedAt) this.timelapse.startedAt = Date.now();
        } else if (wasSdTl && !this.timelapse.stopping) {
          this.timelapse.active = false;
          this.timelapse.activeTarget = null;
          this._notify(`SD таймлапс завершён (${this.timelapse.count} кадров)`, 'success');
          shouldRefreshFinder = true;
        }
      }
    }

    if (localStatus && typeof localStatus === 'object') {
      const vObj = localStatus.video || localStatus;
      const tlObj = localStatus.timelapse || localStatus;

      const bridgeVidActive = Boolean(vObj?.active ?? vObj?.recording ?? localStatus.recording);
      const bridgeTlActive = Boolean(tlObj?.active ?? tlObj?.running ?? localStatus.timelapse_active);

      if (!this.video.active || this.video.activeTarget === 'local-bridge') {
        const wasBridgeRec = this.video.active && this.video.activeTarget === 'local-bridge';
        if (bridgeVidActive) {
          this.video.active = true;
          this.video.activeTarget = 'local-bridge';
          this.video.stopping = Boolean(vObj.stopping);
          this.video.file = vObj.file || vObj.name || this.video.file;
          this.video.frames = Number(vObj.frames ?? this.video.frames) || 0;
          this.video.bytes = Number(vObj.bytes_written ?? vObj.bytes ?? vObj.size ?? this.video.bytes) || 0;
          if (vObj.max_duration_s != null) {
            this.video.maxDuration_s = Number(vObj.max_duration_s) || 0;
          }
          if (vObj.elapsed_s != null) {
            this.video.elapsed_s = Number(vObj.elapsed_s) || 0;
            this.video.startedAt = Date.now() - this.video.elapsed_s * 1000;
          } else if (!this.video.startedAt) {
            this.video.startedAt = Date.now();
          }
          this._startBridgeStatusPolling();
        } else if (wasBridgeRec && !this.video.stopping) {
          this.video.active = false;
          this.video.activeTarget = null;
          this.video.lastSaved = vObj.file || vObj.name || this.video.file;
          this._notify(`Mac MP4 завершено: ${basename(this.video.lastSaved)}`, 'success');
          shouldRefreshFinder = true;
        }
      }

      if (!this.timelapse.active || this.timelapse.activeTarget === 'local-bridge') {
        const wasBridgeTl = this.timelapse.active && this.timelapse.activeTarget === 'local-bridge';
        if (bridgeTlActive) {
          this.timelapse.active = true;
          this.timelapse.activeTarget = 'local-bridge';
          this.timelapse.stopping = Boolean(tlObj.stopping);
          this.timelapse.compiling = Boolean(tlObj.compiling);
          this.timelapse.count = Number(tlObj.frames ?? tlObj.count ?? this.timelapse.count) || 0;
          this.timelapse.maxFrames = Number(tlObj.max_frames ?? tlObj.target ?? this.timelapse.maxFrames) || 0;
          this.timelapse.interval_ms = Number(tlObj.interval_ms ?? this.timelapse.interval_ms) || 5000;
          this.timelapse.file = tlObj.file || tlObj.dir || tlObj.folder || this.timelapse.file;
          if (tlObj.elapsed_s != null) {
            this.timelapse.elapsed_s = Number(tlObj.elapsed_s) || 0;
            this.timelapse.startedAt = Date.now() - this.timelapse.elapsed_s * 1000;
          } else if (!this.timelapse.startedAt) {
            this.timelapse.startedAt = Date.now();
          }
          this._startBridgeStatusPolling();
        } else if (wasBridgeTl && !this.timelapse.stopping) {
          this.timelapse.active = false;
          this.timelapse.activeTarget = null;
          this.timelapse.compiling = false;
          this.timelapse.lastSaved = tlObj.file || tlObj.dir || this.timelapse.file;
          this._notify(`Mac таймлапс завершён: ${basename(this.timelapse.lastSaved)}`, 'success');
          shouldRefreshFinder = true;
        }
      }
    }

    this._syncTargetUI();
    this._renderAll();
    this._stopBridgeStatusPollingIfIdle();

    if (shouldRefreshFinder) {
      this._refreshFinder();
    }
  }

  _startBridgeStatusPolling() {
    if (this._bridgePollTimer || !this._isBridgeAvailable()) return;
    this._bridgePollTimer = setInterval(async () => {
      if (
        !this._isBridgeAvailable() ||
        (this.video.activeTarget !== 'local-bridge' && this.timelapse.activeTarget !== 'local-bridge')
      ) {
        this._stopBridgeStatusPollingIfIdle();
        return;
      }
      try {
        const status = await this._callBridge('GET', '/local/record/status');
        this.updateFromStatus(null, status);
      } catch {
        // ignore transient poll failures
      }
    }, 1500);
  }

  _stopBridgeStatusPollingIfIdle() {
    if (
      this._bridgePollTimer &&
      this.video.activeTarget !== 'local-bridge' &&
      this.timelapse.activeTarget !== 'local-bridge'
    ) {
      clearInterval(this._bridgePollTimer);
      this._bridgePollTimer = null;
    }
  }

  _ensureTickTimer() {
    if (this._uiTickTimer) return;
    this._uiTickTimer = setInterval(() => {
      if (!this.video.active && !this.timelapse.active) return;
      if (this.video.active && this.video.startedAt) {
        this.video.elapsed_s = Math.max(0, Math.floor((Date.now() - this.video.startedAt) / 1000));
      }
      if (this.timelapse.active && this.timelapse.startedAt) {
        this.timelapse.elapsed_s = Math.max(0, Math.floor((Date.now() - this.timelapse.startedAt) / 1000));
      }
      this._renderHudBadge();
      this._renderVideoStatus();
      this._renderTimelapseStatus();
    }, 500);
  }

  // =========================================================================
  // UI Rendering
  // =========================================================================

  _renderAll() {
    this._renderHudBadge();
    this._renderQuickButtons();
    this._renderPhotoStatus();
    this._renderVideoStatus();
    this._renderTimelapseStatus();
  }

  _setPhotoButtonsBusy(busy) {
    if (this.els.btnTakePhoto) this.els.btnTakePhoto.disabled = busy;
    if (this.els.btnQuickPhoto) {
      this.els.btnQuickPhoto.disabled = busy;
      this.els.btnQuickPhoto.classList.toggle('busy', busy);
    }
  }

  _flashShutterUI() {
    const btn = this.els.btnQuickPhoto;
    if (btn) {
      btn.classList.add('flash-capture');
      setTimeout(() => btn.classList.remove('flash-capture'), 280);
    }
  }

  _renderQuickButtons() {
    const btn = this.els.btnQuickRec;
    if (!btn) return;
    const rec = this.video.active;
    btn.classList.toggle('recording', rec);
    btn.classList.toggle('is-recording', rec);
    btn.classList.toggle('active', rec);
    btn.setAttribute('aria-pressed', rec ? 'true' : 'false');
    btn.title = rec
      ? `Остановить запись (${this._shortTargetLabel(this.video.activeTarget)})`
      : `Начать запись видео (${this._shortTargetLabel()})`;

    const labelEl = btn.querySelector('.btn-label');
    if (labelEl) {
      labelEl.textContent = rec ? 'Стоп' : 'Запись';
    }
  }

  _renderHudBadge() {
    const badge = this.els.hudRecBadge;
    if (!badge) return;

    const parts = [];
    if (this.video.active) {
      const tag = this._shortTargetLabel(this.video.activeTarget);
      parts.push(`REC ${tag} ${formatDuration(this.video.elapsed_s)}`);
    }
    if (this.timelapse.active) {
      const tag = this._shortTargetLabel(this.timelapse.activeTarget);
      const totalDur =
        this.timelapse.duration_s > 0
          ? this.timelapse.duration_s
          : this.timelapse.maxFrames > 0 && this.timelapse.interval_ms > 0
          ? Math.round((this.timelapse.maxFrames * this.timelapse.interval_ms) / 1000)
          : 0;
      const progress =
        totalDur > 0
          ? `${formatDuration(this.timelapse.elapsed_s)}/${formatDuration(totalDur)}`
          : `${formatDuration(this.timelapse.elapsed_s)} (${this.timelapse.count}f)`;
      parts.push(this.timelapse.compiling ? `TL ${tag} MP4...` : `TL ${tag} ${progress}`);
    }

    const active = parts.length > 0;
    badge.classList.toggle('hidden', !active);
    badge.hidden = !active;
    badge.classList.toggle('recording', active);

    if (active) {
      const text = parts.join(' · ');
      const dot = badge.querySelector('.hud-rec-dot');
      const spans = Array.from(badge.querySelectorAll('span'));
      const textSpan = spans.find((s) => !s.classList.contains('hud-rec-dot'));
      if (dot && textSpan) {
        textSpan.textContent = text;
      } else {
        badge.innerHTML = `<span class="hud-rec-dot"></span><span>${escapeHtml(text)}</span>`;
      }
    }
  }

  _renderPhotoStatus() {
    const box = this.els.photoStatusBox;
    if (!box) return;
    if (this.photo.error) {
      box.innerHTML = `<span class="status-err">Ошибка: ${escapeHtml(this.photo.error)}</span>`;
    } else if (this.photo.lastSaved) {
      box.innerHTML = `Последний снимок (${escapeHtml(this.photo.lastTarget)}): <strong>${escapeHtml(basename(this.photo.lastSaved))}</strong>`;
    } else {
      box.textContent = `Готов · ${this._describeTarget(this.target)}`;
    }
  }

  _renderVideoStatus() {
    if (this.els.btnStartVideo) {
      this.els.btnStartVideo.disabled = this.video.active || this.video.stopping;
    }
    if (this.els.btnStopVideo) {
      this.els.btnStopVideo.disabled = !this.video.active || this.video.stopping;
    }
    if (this.els.btnVideoToggle) {
      this.els.btnVideoToggle.classList.toggle('recording', this.video.active);
      this.els.btnVideoToggle.textContent = this.video.active ? 'Остановить' : 'Начать запись';
    }

    const box = this.els.videoStatusBox;
    if (!box) return;

    box.classList.toggle('recording', this.video.active);
    box.classList.toggle('active', this.video.active);
    box.classList.toggle('error', Boolean(this.video.error));

    if (this.video.stopping) {
      box.innerHTML = `<strong>Завершение записи и сохранение файла...</strong>`;
      return;
    }

    if (this.video.active) {
      const targetName =
        this.video.activeTarget === 'sd'
          ? 'SD-карта (AVI)'
          : this.video.activeTarget === 'local-bridge'
          ? 'Mac FFmpeg (MP4)'
          : 'BrowserVault (WebM)';
      const elapsed = formatDuration(this.video.elapsed_s);
      const maxStr = this.video.maxDuration_s > 0 ? ` / ${formatDuration(this.video.maxDuration_s)}` : '';
      const meta = [`${elapsed}${maxStr}`];
      if (this.video.frames > 0) meta.push(`${this.video.frames} кадр.`);
      if (this.video.bytes > 0) meta.push(formatBytes(this.video.bytes));
      const fname = basename(this.video.file);

      box.innerHTML =
        `<div><strong>● Запись (${escapeHtml(targetName)})</strong> — ${escapeHtml(meta.join(' · '))}</div>` +
        (fname ? `<div class="mono" style="opacity:0.8;font-size:0.85em;margin-top:2px;">${escapeHtml(fname)}</div>` : '');
      return;
    }

    if (this.video.error) {
      box.innerHTML = `<span class="status-err">Ошибка: ${escapeHtml(this.video.error)}</span>`;
      return;
    }

    if (this.video.lastSaved) {
      box.innerHTML = `Готов · Сохранено: <strong class="mono">${escapeHtml(basename(this.video.lastSaved))}</strong>`;
    } else {
      box.textContent = `Готов к записи · ${this._describeTarget(this.target)}`;
    }
  }

  _renderTimelapseStatus() {
    if (this.els.btnStartTimelapse) {
      this.els.btnStartTimelapse.disabled = this.timelapse.active || this.timelapse.stopping;
    }
    if (this.els.btnStopTimelapse) {
      this.els.btnStopTimelapse.disabled = !this.timelapse.active || this.timelapse.stopping;
    }
    if (this.els.btnTlToggle) {
      this.els.btnTlToggle.classList.toggle('recording', this.timelapse.active);
      this.els.btnTlToggle.textContent = this.timelapse.active ? 'Стоп' : 'Старт таймлапса';
    }

    const box = this.els.tlStatusBox;
    if (!box) return;

    box.classList.toggle('recording', this.timelapse.active);
    box.classList.toggle('active', this.timelapse.active);
    box.classList.toggle('error', Boolean(this.timelapse.error));

    if (this.timelapse.compiling) {
      box.innerHTML = `<strong>Сборка видео таймлапса (${this.timelapse.count} кадров)...</strong>`;
      return;
    }

    if (this.timelapse.stopping) {
      box.innerHTML = `<strong>Остановка таймлапса...</strong>`;
      return;
    }

    if (this.timelapse.active) {
      const targetName =
        this.timelapse.activeTarget === 'sd'
          ? 'SD-карта'
          : this.timelapse.activeTarget === 'local-bridge'
          ? 'Mac Bridge'
          : 'BrowserVault';
      const totalDur =
        this.timelapse.duration_s > 0
          ? this.timelapse.duration_s
          : this.timelapse.maxFrames > 0 && this.timelapse.interval_ms > 0
          ? Math.round((this.timelapse.maxFrames * this.timelapse.interval_ms) / 1000)
          : 0;
      const elapsed = formatDuration(this.timelapse.elapsed_s);
      const timeStr =
        totalDur > 0
          ? `${elapsed} / ${formatDuration(totalDur)} (осталось ${formatDuration(Math.max(0, totalDur - this.timelapse.elapsed_s))})`
          : `${elapsed} (∞)`;
      const framesStr =
        this.timelapse.maxFrames > 0
          ? `${this.timelapse.count}/${this.timelapse.maxFrames} кадр.`
          : `${this.timelapse.count} кадр.`;
      const intervalStr = `${(this.timelapse.interval_ms / 1000).toFixed(1)} с`;

      box.innerHTML =
        `<div><strong>● Таймлапс (${escapeHtml(targetName)})</strong> — ${escapeHtml(timeStr)} · ${escapeHtml(framesStr)} · каждые ${escapeHtml(intervalStr)}</div>` +
        (this.timelapse.file
          ? `<div class="mono" style="opacity:0.8;font-size:0.85em;margin-top:2px;">${escapeHtml(this.timelapse.file)}</div>`
          : '');
      return;
    }

    if (this.timelapse.error) {
      box.innerHTML = `<span class="status-err">Ошибка: ${escapeHtml(this.timelapse.error)}</span>`;
      return;
    }

    if (this.timelapse.lastSaved) {
      box.innerHTML = `Таймлапс не активен · Последний: <strong class="mono">${escapeHtml(basename(this.timelapse.lastSaved))}</strong>`;
    } else {
      box.textContent = `Таймлапс не активен · ${this._describeTarget(this.target)}`;
    }
  }

  // =========================================================================
  // Finder Refresh, Events & Cleanup
  // =========================================================================

  async _refreshFinder() {
    try {
      if (this.finder && typeof this.finder.refreshAll === 'function') {
        await this.finder.refreshAll();
      } else if (this.finder && typeof this.finder.refresh === 'function') {
        await this.finder.refresh();
      }
    } catch {
      // ignore finder refresh errors
    }
  }

  _notifyRecordingChange(info) {
    if (typeof this.opts?.onRecordingChange === 'function') {
      try {
        this.opts.onRecordingChange(info);
      } catch {
        // ignore
      }
    }
  }

  _emitSavedEvent(kind, target, result) {
    this._notifyRecordingChange({
      kind,
      target,
      result,
      active: Boolean(this.video.active || this.timelapse.active),
    });
    if (typeof this.transport?.dispatchEvent === 'function') {
      try {
        this.transport.dispatchEvent(new CustomEvent('recording-saved', { detail: { kind, target, result } }));
      } catch {
        // ignore
      }
    }
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('recorder:saved', { detail: { kind, target, result } }));
    }
  }

  _notify(message, type = 'info') {
    const fn =
      this.opts.toast ||
      this.opts.showToast ||
      this.opts.onToast ||
      this.opts.notify ||
      (typeof window !== 'undefined' && (window.showToast || window.toast));
    if (typeof fn === 'function') {
      try {
        fn(message, type);
        return;
      } catch {
        // ignore toast errors
      }
    }
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('studio:toast', { detail: { message, type } }));
    }
  }

  destroy() {
    if (this._transportListenersBound && typeof this.transport?.removeEventListener === 'function') {
      this.transport.removeEventListener('state', this._onTransportState);
      this.transport.removeEventListener('event', this._onTransportEvent);
      this._transportListenersBound = false;
    }
    if (this._uiTickTimer) {
      clearInterval(this._uiTickTimer);
      this._uiTickTimer = null;
    }
    if (this._bridgePollTimer) {
      clearInterval(this._bridgePollTimer);
      this._bridgePollTimer = null;
    }
    if (this._brVideo.pumpTimer) {
      clearInterval(this._brVideo.pumpTimer);
      this._brVideo.pumpTimer = null;
    }
    if (this._brTl.timer) {
      clearTimeout(this._brTl.timer);
      this._brTl.timer = null;
    }
  }
}

export default RecorderController;

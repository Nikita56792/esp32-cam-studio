/**
 * ESP32-CAM Studio — Camera & OV2640 Sensor Controls
 *
 * Manages the interactive `#resolutionGrid` pills, `#selFramesize` selector,
 * `#expectedFpsInfo` display, Flash LED toggle/slider, and all OV2640 sensor
 * controls with debounced `POST /api/camera/config` calls and live status sync.
 */

// Exact Arduino-ESP32 3.3.8 (esp32-camera) OV2640 framesize_t enum defaults.
// Overridden automatically when GET /api/camera/resolutions responds from ESP32.
export const DEFAULT_OV2640_RESOLUTIONS = [
  { framesize: 0,  name: '96X96',   width: 96,   height: 96,   expected_fps_min: 25, expected_fps_max: 30, expected_fps: 28,  recommended_quality: 10 },
  { framesize: 1,  name: 'QQVGA',   width: 160,  height: 120,  expected_fps_min: 25, expected_fps_max: 30, expected_fps: 28,  recommended_quality: 10 },
  { framesize: 3,  name: 'QCIF',    width: 176,  height: 144,  expected_fps_min: 24, expected_fps_max: 30, expected_fps: 27,  recommended_quality: 10 },
  { framesize: 4,  name: 'HQVGA',   width: 240,  height: 176,  expected_fps_min: 24, expected_fps_max: 30, expected_fps: 26,  recommended_quality: 10 },
  { framesize: 5,  name: '240X240', width: 240,  height: 240,  expected_fps_min: 22, expected_fps_max: 28, expected_fps: 25,  recommended_quality: 10 },
  { framesize: 6,  name: 'QVGA',    width: 320,  height: 240,  expected_fps_min: 22, expected_fps_max: 28, expected_fps: 25,  recommended_quality: 10 },
  { framesize: 8,  name: 'CIF',     width: 400,  height: 296,  expected_fps_min: 20, expected_fps_max: 26, expected_fps: 24,  recommended_quality: 11 },
  { framesize: 9,  name: 'HVGA',    width: 480,  height: 320,  expected_fps_min: 18, expected_fps_max: 25, expected_fps: 22,  recommended_quality: 11 },
  { framesize: 10, name: 'VGA',     width: 640,  height: 480,  expected_fps_min: 16, expected_fps_max: 24, expected_fps: 20,  recommended_quality: 12 },
  { framesize: 11, name: 'SVGA',    width: 800,  height: 600,  expected_fps_min: 14, expected_fps_max: 22, expected_fps: 18,  recommended_quality: 12 },
  { framesize: 12, name: 'XGA',     width: 1024, height: 768,  expected_fps_min: 8,  expected_fps_max: 14, expected_fps: 11,  recommended_quality: 14 },
  { framesize: 13, name: 'HD',      width: 1280, height: 720,  expected_fps_min: 7,  expected_fps_max: 13, expected_fps: 10,  recommended_quality: 14 },
  { framesize: 14, name: 'SXGA',    width: 1280, height: 1024, expected_fps_min: 5,  expected_fps_max: 10, expected_fps: 7.5, recommended_quality: 15 },
  { framesize: 15, name: 'UXGA',    width: 1600, height: 1200, expected_fps_min: 4,  expected_fps_max: 8,  expected_fps: 6,   recommended_quality: 16 },
];

const DEFAULT_DEBOUNCE_MS = 140;
const LOCAL_EDIT_GRACE_MS = 1200;
const DEFAULT_FLASH_TOGGLE_DUTY = 180;

export class CameraControls {
  /**
   * Supports:
   *  - new CameraControls(api, streamEngine, options)
   *  - new CameraControls(api, options)
   *  - new CameraControls(options)
   */
  constructor(apiOrOptions = null, streamOrOptions = null, maybeOptions = {}) {
    let api = null;
    let streamEngine = null;
    let opts = {};

    if (apiOrOptions && typeof apiOrOptions === 'object') {
      const looksLikeOptions =
        'api' in apiOrOptions ||
        'streamEngine' in apiOrOptions ||
        'debounceMs' in apiOrOptions ||
        'onConfigApplied' in apiOrOptions;

      if (looksLikeOptions) {
        opts = apiOrOptions;
        api = opts.api || null;
        streamEngine = opts.streamEngine || null;
      } else {
        api = apiOrOptions;
        if (streamOrOptions && typeof streamOrOptions === 'object') {
          if (typeof streamOrOptions.setExpectedFps === 'function') {
            streamEngine = streamOrOptions;
            opts = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
          } else {
            opts = streamOrOptions;
            streamEngine = opts.streamEngine || null;
          }
        }
      }
    }

    this.api = api;
    this.streamEngine = streamEngine;
    this.opts = opts;

    this.debounceMs =
      Number(opts.debounceMs) >= 0 ? Number(opts.debounceMs) : DEFAULT_DEBOUNCE_MS;
    this._onConfigApplied =
      typeof opts.onConfigApplied === 'function' ? opts.onConfigApplied : null;
    this._onError = typeof opts.onError === 'function' ? opts.onError : null;
    this._onToast = typeof opts.onToast === 'function' ? opts.onToast : null;

    this._resolutions = DEFAULT_OV2640_RESOLUTIONS.map((r) => ({ ...r }));
    this._resolutionsLoadedFromDevice = false;
    this._currentFramesize = 11; // SVGA default
    this._currentConfig = {
      framesize: 11,
      quality: 12,
      flash_duty: 0,
      brightness: 0,
      contrast: 0,
      saturation: 0,
      hmirror: false,
      vflip: false,
      awb: true,
      aec2: true,
      agc: true,
      special_effect: 0,
    };
    this._lastNonZeroFlash = DEFAULT_FLASH_TOGGLE_DUTY;

    // Debounce & concurrency control
    this._pendingPatch = {};
    this._debounceTimer = null;
    this._inFlight = false;
    this._queuedAfterFlight = false;
    this._activeControls = new Set();
    this._localEditAt = new Map();

    // DOM & listener cleanup
    this._dom = {};
    this._cleanups = [];
    this._initialized = false;

    if (opts.autoInit !== false && typeof document !== 'undefined') {
      this.init();
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle & Public API
  // ---------------------------------------------------------------------------

  init() {
    if (this._initialized) return this;
    this._initialized = true;

    this._resolveDom();
    this._renderResolutionControls();
    this._bindControls();
    this._updateResolutionUI(this._currentFramesize, null);
    this._updateFlashToggleUI(this._currentConfig.flash_duty);
    return this;
  }

  setStreamEngine(engine) {
    this.streamEngine = engine || null;
    const spec = this._findResolution(this._currentFramesize);
    if (spec && this.streamEngine && typeof this.streamEngine.setExpectedFps === 'function') {
      this.streamEngine.setExpectedFps(spec.expected_fps, this._formatFpsRange(spec));
    }
  }

  getResolutions() {
    return this._resolutions.map((r) => ({ ...r }));
  }

  getCurrentConfig() {
    return { ...this._currentConfig };
  }

  async loadResolutions() {
    try {
      const data = await this._espGet('/api/camera/resolutions');
      const list = Array.isArray(data)
        ? data
        : Array.isArray(data?.resolutions)
          ? data.resolutions
          : null;

      if (list && list.length > 0) {
        this._resolutions = list.map((item) => this._normalizeResolution(item));
        this._resolutionsLoadedFromDevice = true;
        this._renderResolutionControls();
        this._updateResolutionUI(this._currentFramesize, null);
      }
      return this._resolutions;
    } catch (err) {
      this._handleError('Failed to load camera resolutions', err);
      return this._resolutions;
    }
  }

  async selectResolution(framesize) {
    const fs = Number(framesize);
    if (!Number.isFinite(fs)) return;

    this._currentFramesize = fs;
    this._currentConfig.framesize = fs;
    this._markLocalEdit('framesize');
    this._updateResolutionUI(fs, null);

    // Resolution changes feel snappiest when applied immediately
    return this.applyConfig({ framesize: fs }, true);
  }

  async toggleFlash() {
    const current = Number(this._currentConfig.flash_duty) || 0;
    const nextDuty = current > 0 ? 0 : Math.max(16, Math.min(255, this._lastNonZeroFlash));
    if (nextDuty > 0) {
      this._lastNonZeroFlash = nextDuty;
    }

    this._currentConfig.flash_duty = nextDuty;
    this._markLocalEdit('flash_duty');

    if (this._dom.rngFlash) {
      this._dom.rngFlash.value = String(nextDuty);
      this._updateRangeReadout(this._dom.rngFlash, nextDuty, 'flash_duty');
    }
    this._updateFlashToggleUI(nextDuty);

    return this.applyConfig({ flash_duty: nextDuty }, true);
  }

  async reset() {
    const btn = this._dom.btnCamReset;
    if (btn) btn.disabled = true;

    try {
      this._clearDebounce();
      this._pendingPatch = {};
      const result = await this._espPost('/api/camera/reset', {});
      const cam = result?.camera || result;
      if (cam && typeof cam === 'object') {
        this._localEditAt.clear();
        this.syncFromStatus(cam);
      }
      this._toast('Camera sensor reset to optimal defaults', 'info');
      if (this._onConfigApplied) {
        this._onConfigApplied(cam || result, { reset: true });
      }
      return cam || result;
    } catch (err) {
      this._handleError('Failed to reset camera', err);
      throw err;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /**
   * Queues a partial camera config update to `POST /api/camera/config`.
   * Set `immediate = true` to flush right away (used for toggles/pills).
   */
  applyConfig(partialConfig, immediate = false) {
    if (!partialConfig || typeof partialConfig !== 'object') {
      return Promise.resolve(null);
    }

    for (const [k, v] of Object.entries(partialConfig)) {
      this._pendingPatch[k] = v;
      this._currentConfig[k] = v;
      this._markLocalEdit(k);
    }

    this._clearDebounce();

    if (immediate || this.debounceMs === 0) {
      return this._flushPendingConfig();
    }

    return new Promise((resolve) => {
      this._debounceTimer = setTimeout(async () => {
        this._debounceTimer = null;
        const res = await this._flushPendingConfig();
        resolve(res);
      }, this.debounceMs);
    });
  }

  /**
   * Synchronizes all UI controls, active resolution pill, expected FPS badge,
   * and slider readouts from a live `/api/status` camera payload.
   */
  syncFromStatus(camStatus) {
    if (!camStatus || typeof camStatus !== 'object') return;
    this._resolveDom();

    // Support passing full /api/status payload or nested .camera object
    const cam = camStatus.camera && typeof camStatus.camera === 'object'
      ? camStatus.camera
      : camStatus;

    // Resolve framesize (prefer numeric framesize, fall back to name lookup)
    let fs = Number(cam.framesize);
    if (!Number.isFinite(fs) && typeof cam.resolution === 'string') {
      const byName = this._resolutions.find(
        (r) => r.name.toUpperCase() === cam.resolution.toUpperCase()
      );
      if (byName) fs = byName.framesize;
    }

    if (Number.isFinite(fs) && !this._isLocallyLocked('framesize', this._dom.selFramesize)) {
      this._currentFramesize = fs;
      this._currentConfig.framesize = fs;
      this._updateResolutionUI(fs, cam);
    } else if (cam.expected_fps) {
      this._updateResolutionUI(this._currentFramesize, cam);
    }

    // Sliders
    this._syncRange(this._dom.rngQuality, 'quality', cam.quality);
    this._syncRange(this._dom.rngFlash, 'flash_duty', cam.flash_duty);
    this._syncRange(this._dom.rngBrightness, 'brightness', cam.brightness);
    this._syncRange(this._dom.rngContrast, 'contrast', cam.contrast);
    this._syncRange(this._dom.rngSaturation, 'saturation', cam.saturation);

    // Track last non-zero flash duty & update toggle button state
    if (
      cam.flash_duty !== undefined &&
      !this._isLocallyLocked('flash_duty', this._dom.rngFlash)
    ) {
      const duty = Number(cam.flash_duty) || 0;
      if (duty > 0) this._lastNonZeroFlash = duty;
      this._updateFlashToggleUI(duty);
    }

    // Checkboxes
    this._syncCheckbox(this._dom.chkHmirror, 'hmirror', cam.hmirror);
    this._syncCheckbox(this._dom.chkVflip, 'vflip', cam.vflip);
    this._syncCheckbox(this._dom.chkAwb, 'awb', cam.awb);
    this._syncCheckbox(this._dom.chkAec, 'aec2', cam.aec2 !== undefined ? cam.aec2 : cam.aec);
    this._syncCheckbox(this._dom.chkAgc, 'agc', cam.agc);

    // Select
    this._syncSelect(this._dom.selSpecialEffect, 'special_effect', cam.special_effect);
  }

  destroy() {
    this._clearDebounce();
    for (const fn of this._cleanups) {
      try {
        fn();
      } catch {
        // Ignore cleanup errors
      }
    }
    this._cleanups = [];
    this._initialized = false;
  }

  // ---------------------------------------------------------------------------
  // Resolution Grid & Expected FPS Rendering
  // ---------------------------------------------------------------------------

  _renderResolutionControls() {
    this._resolveDom();

    // 1. Populate #resolutionGrid with interactive pills
    const grid = this._dom.resolutionGrid;
    if (grid) {
      grid.innerHTML = '';
      const frag = document.createDocumentFragment();

      for (const spec of this._resolutions) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'res-btn';
        btn.dataset.framesize = String(spec.framesize);
        btn.dataset.resolution = spec.name;
        btn.setAttribute('aria-pressed', 'false');
        btn.title = `${spec.name} (${spec.width}×${spec.height}) · Ожидаемо ${this._formatFpsRange(spec)} · Рекомендуемое качество JPEG: ${spec.recommended_quality}`;

        const metaSpan = document.createElement('span');
        metaSpan.className = 'res-meta';

        const nameSpan = document.createElement('span');
        nameSpan.className = 'res-name';
        nameSpan.textContent = spec.name;

        const dimsSpan = document.createElement('span');
        dimsSpan.className = 'res-dims';
        dimsSpan.textContent = `${spec.width}×${spec.height}`;

        metaSpan.append(nameSpan, dimsSpan);

        const fpsBadge = document.createElement('span');
        const tierClass =
          spec.expected_fps < 9 ? ' low' : spec.expected_fps < 20 ? ' mid' : '';
        fpsBadge.className = `fps-badge${tierClass}`;
        fpsBadge.textContent = this._formatFpsRange(spec);

        btn.append(metaSpan, fpsBadge);
        btn.addEventListener('click', () => {
          this.selectResolution(spec.framesize);
        });

        frag.appendChild(btn);
      }

      grid.appendChild(frag);
    }

    // 2. Populate #selFramesize dropdown
    const sel = this._dom.selFramesize;
    if (sel) {
      sel.innerHTML = '';
      const frag = document.createDocumentFragment();
      for (const spec of this._resolutions) {
        const opt = document.createElement('option');
        opt.value = String(spec.framesize);
        opt.textContent = `${spec.name} (${spec.width}×${spec.height}) · ${this._formatFpsRange(spec)}`;
        frag.appendChild(opt);
      }
      sel.appendChild(frag);
      sel.value = String(this._currentFramesize);
    }
  }

  _updateResolutionUI(framesize, camStatus) {
    const spec = this._findResolution(framesize);
    const fsStr = String(framesize);

    // Highlight active pill in #resolutionGrid
    const grid = this._dom.resolutionGrid;
    if (grid) {
      const pills = grid.querySelectorAll('[data-framesize]');
      for (const pill of pills) {
        const isActive = pill.dataset.framesize === fsStr;
        pill.classList.toggle('active', isActive);
        pill.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      }
    }

    // Sync #selFramesize
    const sel = this._dom.selFramesize;
    if (sel && sel.value !== fsStr) {
      const hasOption = Array.from(sel.options).some((o) => o.value === fsStr);
      if (hasOption) {
        sel.value = fsStr;
      }
    }

    // Compute expected FPS metadata
    const expectedFps =
      spec?.expected_fps ||
      (Number(camStatus?.expected_fps) > 0 ? Number(camStatus.expected_fps) : 0);
    const fpsLabel = spec
      ? this._formatFpsRange(spec)
      : expectedFps > 0
        ? `~${Math.round(expectedFps)} FPS`
        : '--';

    // Update #expectedFpsInfo
    const infoEl = this._dom.expectedFpsInfo;
    if (infoEl) {
      if (spec) {
        const recQ = spec.recommended_quality
          ? ` · Рекомендуемое качество JPEG: ${spec.recommended_quality}`
          : '';
        infoEl.textContent = `${spec.name} ${spec.width}×${spec.height} · Ожидаемо: ${fpsLabel}${recQ}`;
      } else if (camStatus && camStatus.width && camStatus.height) {
        const resName = camStatus.resolution || `${camStatus.width}×${camStatus.height}`;
        infoEl.textContent = `${resName} ${camStatus.width}×${camStatus.height} · Ожидаемо: ${fpsLabel}`;
      } else {
        infoEl.textContent = `Ожидаемо: ${fpsLabel}`;
      }
    }

    // Sync expected FPS into StreamEngine HUD
    if (this.streamEngine && typeof this.streamEngine.setExpectedFps === 'function') {
      this.streamEngine.setExpectedFps(expectedFps, fpsLabel);
    }
  }

  // ---------------------------------------------------------------------------
  // Control Event Binding
  // ---------------------------------------------------------------------------

  _bindControls() {
    // Framesize dropdown
    this._listen(this._dom.selFramesize, 'change', (e) => {
      this.selectResolution(Number(e.target.value));
    });

    // Range sliders (debounced POST /api/camera/config)
    this._bindRangeControl(this._dom.rngQuality, 'quality');
    this._bindRangeControl(this._dom.rngFlash, 'flash_duty', (val) => {
      if (val > 0) this._lastNonZeroFlash = val;
      this._updateFlashToggleUI(val);
    });
    this._bindRangeControl(this._dom.rngBrightness, 'brightness');
    this._bindRangeControl(this._dom.rngContrast, 'contrast');
    this._bindRangeControl(this._dom.rngSaturation, 'saturation');

    // Checkboxes (immediate POST /api/camera/config)
    this._bindCheckboxControl(this._dom.chkHmirror, 'hmirror');
    this._bindCheckboxControl(this._dom.chkVflip, 'vflip');
    this._bindCheckboxControl(this._dom.chkAwb, 'awb');
    this._bindCheckboxControl(this._dom.chkAec, 'aec2');
    this._bindCheckboxControl(this._dom.chkAgc, 'agc');

    // Select controls (immediate POST /api/camera/config)
    this._bindSelectControl(this._dom.selSpecialEffect, 'special_effect');

    // Action buttons
    this._listen(this._dom.btnCamReset, 'click', () => {
      this.reset().catch(() => {});
    });

    this._listen(this._dom.btnFlashToggle, 'click', () => {
      this.toggleFlash().catch(() => {});
    });
  }

  _bindRangeControl(el, key, onInputExtra = null) {
    if (!el) return;

    const markActive = () => this._activeControls.add(el.id || key);
    const clearActive = () => this._activeControls.delete(el.id || key);

    this._listen(el, 'pointerdown', markActive);
    this._listen(el, 'pointerup', clearActive);
    this._listen(el, 'blur', clearActive);

    this._listen(el, 'input', () => {
      const val = Number(el.value);
      this._updateRangeReadout(el, val, key);
      if (onInputExtra) onInputExtra(val);
      this.applyConfig({ [key]: val }, false);
    });

    this._listen(el, 'change', () => {
      clearActive();
      const val = Number(el.value);
      this._updateRangeReadout(el, val, key);
      if (onInputExtra) onInputExtra(val);
      this.applyConfig({ [key]: val }, true);
    });

    // Initialize readout to current DOM default
    this._updateRangeReadout(el, Number(el.value), key);
  }

  _bindCheckboxControl(el, key) {
    if (!el) return;
    this._listen(el, 'change', () => {
      this.applyConfig({ [key]: Boolean(el.checked) }, true);
    });
  }

  _bindSelectControl(el, key) {
    if (!el) return;
    this._listen(el, 'change', () => {
      const num = Number(el.value);
      const value = Number.isFinite(num) ? num : el.value;
      this.applyConfig({ [key]: value }, true);
    });
  }

  // ---------------------------------------------------------------------------
  // Debounced Serialized POST /api/camera/config Dispatch
  // ---------------------------------------------------------------------------

  async _flushPendingConfig() {
    if (this._inFlight) {
      this._queuedAfterFlight = true;
      return null;
    }

    const keys = Object.keys(this._pendingPatch);
    if (keys.length === 0) return null;

    const payload = { ...this._pendingPatch };
    this._pendingPatch = {};
    this._inFlight = true;

    try {
      const response = await this._espPost('/api/camera/config', payload);
      const cam = response?.camera || response;

      if (this._onConfigApplied) {
        try {
          this._onConfigApplied(cam, payload);
        } catch {
          // Ignore callback error
        }
      }

      // Sync any authoritative fields from the ESP32 response if no newer edit is queued
      if (
        cam &&
        typeof cam === 'object' &&
        Object.keys(this._pendingPatch).length === 0 &&
        !this._queuedAfterFlight
      ) {
        // Release local edit locks for keys just acknowledged by ESP32
        for (const k of keys) {
          this._localEditAt.delete(k);
        }
        this.syncFromStatus(cam);
      }

      return cam;
    } catch (err) {
      this._handleError('Failed to apply camera settings', err);
      return null;
    } finally {
      this._inFlight = false;
      if (this._queuedAfterFlight || Object.keys(this._pendingPatch).length > 0) {
        this._queuedAfterFlight = false;
        this._flushPendingConfig();
      }
    }
  }

  _clearDebounce() {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Sync & Readout Helpers
  // ---------------------------------------------------------------------------

  _syncRange(el, key, value) {
    if (value === undefined || value === null) return;
    const num = Number(value);
    if (!Number.isFinite(num)) return;
    if (this._isLocallyLocked(key, el)) return;

    this._currentConfig[key] = num;
    if (el) {
      if (Number(el.value) !== num) {
        el.value = String(num);
      }
      this._updateRangeReadout(el, num, key);
    }
  }

  _syncCheckbox(el, key, value) {
    if (value === undefined || value === null) return;
    const boolVal = Boolean(value);
    if (this._isLocallyLocked(key, el)) return;

    this._currentConfig[key] = boolVal;
    if (el && el.checked !== boolVal) {
      el.checked = boolVal;
    }
  }

  _syncSelect(el, key, value) {
    if (value === undefined || value === null) return;
    if (this._isLocallyLocked(key, el)) return;

    this._currentConfig[key] = value;
    if (el) {
      const strVal = String(value);
      if (el.value !== strVal) {
        el.value = strVal;
      }
    }
  }

  _updateRangeReadout(inputEl, val, key) {
    if (!inputEl || !Number.isFinite(val)) return;
    const readout = this._findReadoutElement(inputEl);
    if (!readout) return;

    if (key === 'flash_duty') {
      const max = Number(inputEl.max) || 255;
      const pct = Math.round((val / max) * 100);
      readout.textContent = val > 0 ? `${val} (${pct}%)` : '0';
    } else if (key === 'brightness' || key === 'contrast' || key === 'saturation' || key === 'ae_level') {
      readout.textContent = val > 0 ? `+${val}` : String(val);
    } else {
      readout.textContent = String(val);
    }
  }

  _findReadoutElement(inputEl) {
    if (!inputEl || !inputEl.id || typeof document === 'undefined') return null;

    // Matches #valQuality, #valFlash, #valBrightness, #valContrast, #valSaturation
    const suffix = inputEl.id.replace(/^(rng|sel|chk)/, '');
    return document.getElementById(`val${suffix}`);
  }

  _updateFlashToggleUI(duty) {
    const btn = this._dom.btnFlashToggle;
    if (!btn) return;
    const isOn = Number(duty) > 0;
    btn.classList.toggle('active', isOn);
    btn.setAttribute('aria-pressed', isOn ? 'true' : 'false');
    btn.dataset.flashState = isOn ? 'on' : 'off';
  }

  _markLocalEdit(key) {
    this._localEditAt.set(key, Date.now());
  }

  _isLocallyLocked(key, el) {
    if (el && this._activeControls.has(el.id || key)) return true;
    const editedAt = this._localEditAt.get(key);
    if (!editedAt) return false;
    if (Date.now() - editedAt < LOCAL_EDIT_GRACE_MS) return true;
    this._localEditAt.delete(key);
    return false;
  }

  _findResolution(framesize) {
    const fs = Number(framesize);
    return this._resolutions.find((r) => Number(r.framesize) === fs) || null;
  }

  _normalizeResolution(item) {
    const min = Number(item.expected_fps_min ?? item.expected_fps ?? 0);
    const max = Number(item.expected_fps_max ?? item.expected_fps ?? min);
    const avg = Number(item.expected_fps ?? (min + max) / 2);
    return {
      framesize: Number(item.framesize),
      name: String(item.name || `${item.width}x${item.height}`),
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      expected_fps_min: min,
      expected_fps_max: max,
      expected_fps: avg,
      recommended_quality: Number(item.recommended_quality) || 12,
    };
  }

  _formatFpsRange(spec) {
    const min = Math.round(Number(spec.expected_fps_min) || 0);
    const max = Math.round(Number(spec.expected_fps_max) || 0);
    if (min > 0 && max > 0 && min !== max) {
      return `~${min}-${max} FPS`;
    }
    const fps = Number(spec.expected_fps) || max || min;
    if (fps > 0) {
      return `~${Number.isInteger(fps) ? fps : fps.toFixed(1)} FPS`;
    }
    return '-- FPS';
  }

  // ---------------------------------------------------------------------------
  // Transport Adapter (Compatible with Bridge or Direct API Clients)
  // ---------------------------------------------------------------------------

  async _espGet(path) {
    const api = this.api;
    if (api) {
      if (path === '/api/camera/resolutions' && typeof api.getCameraResolutions === 'function') {
        return api.getCameraResolutions();
      }
      if (typeof api.espJson === 'function') return api.espJson(path, { method: 'GET' });
      if (typeof api.espFetch === 'function') {
        const res = await api.espFetch(path, { method: 'GET' });
        return this._parseResponse(res);
      }
      if (typeof api.espGet === 'function') return api.espGet(path);
      if (typeof api.get === 'function') return api.get(path);
      if (typeof api.espRequest === 'function') return api.espRequest(path, { method: 'GET' });
      if (typeof api.request === 'function') return api.request(path, { method: 'GET' });
      if (typeof api.espUrl === 'function') {
        return this._rawFetchJson(api.espUrl(path), { method: 'GET' });
      }
    }
    return this._rawFetchJson(path, { method: 'GET' });
  }

  async _espPost(path, body) {
    const api = this.api;
    if (api) {
      if (path === '/api/camera/config' && typeof api.setCameraConfig === 'function') {
        return api.setCameraConfig(body);
      }
      if (path === '/api/camera/reset' && typeof api.resetCamera === 'function') {
        return api.resetCamera();
      }
      if (typeof api.espJson === 'function') {
        return api.espJson(path, { method: 'POST', json: body ?? {} });
      }
      if (typeof api.espFetch === 'function') {
        const res = await api.espFetch(path, { method: 'POST', json: body ?? {} });
        return this._parseResponse(res);
      }
      if (typeof api.espPost === 'function') return api.espPost(path, body);
      if (typeof api.post === 'function') return api.post(path, body);
      if (typeof api.espRequest === 'function') {
        return api.espRequest(path, { method: 'POST', body });
      }
      if (typeof api.request === 'function') {
        return api.request(path, { method: 'POST', body });
      }
      if (typeof api.espUrl === 'function') {
        return this._rawFetchJson(api.espUrl(path), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        });
      }
    }
    return this._rawFetchJson(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  }

  async _parseResponse(res) {
    if (!res) return null;
    if (typeof res.json === 'function') {
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}${text ? `: ${text}` : ''}`);
      }
      const ct = res.headers?.get('content-type') || '';
      if (ct.includes('application/json')) return res.json();
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        return { ok: true, raw: text };
      }
    }
    return res;
  }

  async _rawFetchJson(url, init) {
    const res = await fetch(url, init);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${text ? `: ${text}` : ''}`);
    }
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      return res.json();
    }
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { ok: true, raw: text };
    }
  }

  // ---------------------------------------------------------------------------
  // DOM & Utility Helpers
  // ---------------------------------------------------------------------------

  _resolveDom() {
    if (typeof document === 'undefined') return;
    const byId = (id) => document.getElementById(id);

    this._dom = {
      resolutionGrid: byId('resolutionGrid'),
      selFramesize: byId('selFramesize'),
      expectedFpsInfo: byId('expectedFpsInfo'),
      rngQuality: byId('rngQuality'),
      rngFlash: byId('rngFlash'),
      rngBrightness: byId('rngBrightness'),
      rngContrast: byId('rngContrast'),
      rngSaturation: byId('rngSaturation'),
      chkHmirror: byId('chkHmirror'),
      chkVflip: byId('chkVflip'),
      chkAwb: byId('chkAwb'),
      chkAec: byId('chkAec'),
      chkAgc: byId('chkAgc'),
      selSpecialEffect: byId('selSpecialEffect'),
      btnCamReset: byId('btnCamReset'),
      btnFlashToggle: byId('btnFlashToggle'),
    };
  }

  _listen(el, event, handler) {
    if (!el) return;
    el.addEventListener(event, handler);
    this._cleanups.push(() => el.removeEventListener(event, handler));
  }

  _toast(message, type = 'info') {
    if (this._onToast) {
      try {
        this._onToast(message, type);
      } catch {
        // Ignore toast errors
      }
    }
  }

  _handleError(context, err) {
    console.warn(`[CameraControls] ${context}:`, err);
    if (this._onError) {
      try {
        this._onError(err, context);
      } catch {
        // Ignore callback error
      }
    }
  }
}

export default CameraControls;

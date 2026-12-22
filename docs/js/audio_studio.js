/**
 * HW-508 Audio Studio for ESP32-CAM Studio
 * - Hardware GPIO / Differential (+6dB) / Volume / Boost configuration
 * - Live Microphone Intercom (PTT & Continuous) with Web Audio DSP -> 8kHz uint8 PCM (512B / 64ms)
 * - Music / Audio File Streamer (MP3/WAV/OGG/M4A -> Loudness Maximizer + Piezo EQ -> 8kHz uint8 PCM)
 * - Real-time Oscilloscope (#audioScopeCanvas) & VU Meter (#micVuBar)
 * - Max-Loud Sirens, Melodies, Resonance Frequency Tuner & Interactive Piano
 */

const I2S_SAMPLE_RATE = 16000;
const PWM_SAMPLE_RATE = 8000;
const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SIZE = 1024; // 1024 samples @ 16000 Hz = 64 ms per chunk
const CHUNK_INTERVAL_MS = 64;

const PIANO_NOTES = [
  { note: 'C5',  freq: 523,  black: false, key: 'A' },
  { note: 'C#5', freq: 554,  black: true,  key: 'W' },
  { note: 'D5',  freq: 587,  black: false, key: 'S' },
  { note: 'D#5', freq: 622,  black: true,  key: 'E' },
  { note: 'E5',  freq: 659,  black: false, key: 'D' },
  { note: 'F5',  freq: 698,  black: false, key: 'F' },
  { note: 'F#5', freq: 740,  black: true,  key: 'T' },
  { note: 'G5',  freq: 784,  black: false, key: 'G' },
  { note: 'G#5', freq: 831,  black: true,  key: 'Y' },
  { note: 'A5',  freq: 880,  black: false, key: 'H' },
  { note: 'A#5', freq: 932,  black: true,  key: 'U' },
  { note: 'B5',  freq: 988,  black: false, key: 'J' },
  { note: 'C6',  freq: 1047, black: false, key: 'K' },
  { note: 'C#6', freq: 1109, black: true,  key: 'O' },
  { note: 'D6',  freq: 1175, black: false, key: 'L' },
  { note: 'D#6', freq: 1245, black: true,  key: 'P' },
  { note: 'E6',  freq: 1319, black: false, key: ';' },
  { note: 'F6',  freq: 1397, black: false, key: ''  },
  { note: 'F#6', freq: 1480, black: true,  key: ''  },
  { note: 'G6',  freq: 1568, black: false, key: ''  },
  { note: 'G#6', freq: 1661, black: true,  key: ''  },
  { note: 'A6',  freq: 1760, black: false, key: ''  },
  { note: 'A#6', freq: 1865, black: true,  key: ''  },
  { note: 'B6',  freq: 1976, black: false, key: ''  },
  { note: 'C7',  freq: 2093, black: false, key: ''  },
];

const SIREN_PRESETS = {
  alarm:     { pattern: 'alarm',     duration_ms: 6000, freq_min: 1800, freq_max: 3200 },
  police:    { pattern: 'police',    duration_ms: 6000, freq_min: 1400, freq_max: 2900 },
  ambulance: { pattern: 'ambulance', duration_ms: 6000, freq_min: 1600, freq_max: 2400 },
  fire:      { pattern: 'fire',      duration_ms: 6000, freq_min: 900,  freq_max: 2800 },
  sonar:     { pattern: 'sonar',     duration_ms: 5000, freq_min: 2400, freq_max: 2400 },
  resonant:  { pattern: 'resonant',  duration_ms: 5000, freq_min: 2700, freq_max: 2700 },
  sos:       { pattern: 'sos',       duration_ms: 8000, freq_min: 2700, freq_max: 2700 },
  sweep:     { pattern: 'sweep',     duration_ms: 5000, freq_min: 400,  freq_max: 4000 },
};

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Downsample Float32 mono audio to Int16 signed PCM with clean soft-clip limiter (Hi-Fi 16-bit).
 */
function floatToInt16Pcm(floatSamples, srcRate, targetRate, gain = 1.0) {
  const ratio = srcRate / targetRate;
  const outLen = Math.max(1, Math.floor(floatSamples.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcIdx = i * ratio;
    const i0 = Math.floor(srcIdx);
    const i1 = Math.min(floatSamples.length - 1, i0 + 1);
    const frac = srcIdx - i0;
    const raw = floatSamples[i0] * (1 - frac) + floatSamples[i1] * frac;
    const boosted = Math.tanh(raw * gain);
    out[i] = clamp(Math.round(boosted * 32767), -32768, 32767);
  }
  return out;
}

/**
 * Pack Int16Array into wire frame: 'P','2' + little-endian int16 samples (for I2S Hi-Fi)
 * or uint8 array (for legacy PWM mode).
 */
function packPcmWireFrame(int16Slice, isI2s) {
  if (isI2s) {
    const buf = new Uint8Array(2 + int16Slice.length * 2);
    buf[0] = 0x50; // 'P'
    buf[1] = 0x32; // '2'
    const dv = new DataView(buf.buffer);
    for (let i = 0; i < int16Slice.length; i++) {
      dv.setInt16(2 + i * 2, int16Slice[i], true);
    }
    return buf;
  }
  const u8 = new Uint8Array(int16Slice.length);
  for (let i = 0; i < int16Slice.length; i++) {
    u8[i] = clamp(((int16Slice[i] + 32768) >> 8), 0, 255);
  }
  return u8;
}

export class AudioStudio {
  constructor(transport, opts = {}) {
    this.transport = transport;
    if (typeof opts === 'function') {
      this.toast = opts;
      this.log = () => {};
    } else {
      this.toast = opts.toast || opts.showToast || opts.onToast || (() => {});
      this.log = opts.log || opts.onLog || (() => {});
    }

    this._initialized = false;
    this._cfgDirtyUntil = 0;

    // WebSocket + HTTP PCM fallback state
    this._ws = null;
    this._wsConnecting = null;
    this._wsFailedUntil = 0;
    this._httpInFlight = 0;
    this._pcmSentChunks = 0;

    // Live Mic Intercom state
    this._micActive = false;
    this._micMode = null; // 'ptt' | 'continuous'
    this._micStream = null;
    this._micCtx = null;
    this._micAnalyser = null;
    this._micProcessor = null;
    this._micWorkletUrl = null;
    this._micGainNode = null;
    this._micHighpassNode = null;
    this._micPeakNode = null;
    this._resampleCarry = 0;
    this._audioBackend = 'i2s';
    this._chunkBuf = new Int16Array(CHUNK_SIZE);
    this._chunkPos = 0;

    // Music Streamer state
    this._musicPcm = null; // Uint8Array @ 8000 Hz
    this._musicName = '';
    this._musicDurationS = 0;
    this._musicPlaying = false;
    this._musicOffset = 0; // byte index in _musicPcm
    this._musicTimer = null;
    this._musicNextTick = 0;
    this._musicLastChunk = null;

    // Oscilloscope / VU animation
    this._rafId = null;
    this._scopeBuf = new Uint8Array(256).fill(128);
    this._vuLevel = 0;

    // Active piano / tone state
    this._activePianoFreq = null;
    this._toneSlideTimer = null;

    this.el = {};
  }

  init() {
    if (this._initialized) return this;
    this._initialized = true;

    this._cacheElements();
    this._bindHardwareConfig();
    this._bindMicControls();
    this._bindMusicStreamer();
    this._bindSirensAndMelodies();
    this._bindToneAndPiano();
    this._bindStopAll();
    this._startScopeLoop();

    return this;
  }

  _cacheElements() {
    const $ = (id) => document.getElementById(id);
    this.el = {
      // HW-508 config
      backendSel: $('audioBackendSel'),
      pinSel: $('audioPinSel'),
      diffPinSel: $('audioDiffPinSel'),
      chkDiff: $('chkAudioDiff'),
      rngVol: $('rngAudioVol'),
      volVal: $('valAudioVol'),
      chkBoost: $('chkAudioBoost'),
      btnSaveCfg: $('btnSaveAudioCfg'),

      // Mic intercom
      btnMicPtt: $('btnMicPtt'),
      btnMicToggle: $('btnMicToggle'),
      rngMicGain: $('rngMicGain'),
      valMicGain: $('valMicGain'),
      chkPiezoEq: $('chkPiezoEq'),
      scopeCanvas: $('audioScopeCanvas'),
      micVuBar: $('micVuBar'),
      micStatus: $('micStatusText'),
      bufPct: null,

      // Music streamer
      fileInput: $('audioFileInput'),
      dropZone: $('audioDropZone'),
      btnMusicPlay: $('btnMusicPlay'),
      btnMusicStop: $('btnMusicStop'),
      progressBar: $('musicProgressBar'),
      timeText: $('musicTimeText'),
      musicFileName: $('audioTrackName'),

      // Tone & Piano & Stop
      rngToneFreq: $('rngToneFreq'),
      toneFreqVal: $('valToneFreq'),
      btnTonePlay: $('btnTonePlay'),
      btnToneSweep: $('btnToneSweep'),
      pianoKeys: $('pianoKeys'),
      btnStopAll: $('btnAudioStopAll'),
    };

    if (this.el.rngToneFreq && !this.el.rngToneFreq.value) {
      this.el.rngToneFreq.value = '2700';
    }
    this._updateToneFreqLabel();
    this._updateVolumeLabel();
    this._updateMicGainLabel();
  }

  // ---------------------------------------------------------------------------
  // Transport helpers (compatible with EspTransport method variants)
  // ---------------------------------------------------------------------------

  async _espJson(path, body = null, method = null) {
    const m = method || (body !== null ? 'POST' : 'GET');
    const t = this.transport;

    if (t) {
      if (m === 'POST' && typeof t.postJson === 'function') {
        return await t.postJson(path, body ?? {});
      }
      if (m === 'GET' && typeof t.getJson === 'function') {
        return await t.getJson(path);
      }
      if (typeof t.espJson === 'function') {
        return await t.espJson(path, {
          method: m,
          headers: body !== null ? { 'Content-Type': 'application/json' } : undefined,
          body: body !== null ? JSON.stringify(body) : undefined,
        });
      }
      const fetchFn = t.espFetch || t.fetchEsp || t.apiFetch || t.request;
      if (typeof fetchFn === 'function') {
        const res = await fetchFn.call(t, path, {
          method: m,
          headers: body !== null ? { 'Content-Type': 'application/json' } : undefined,
          body: body !== null ? JSON.stringify(body) : undefined,
        });
        if (res && typeof res.json === 'function') {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return await res.json().catch(() => ({ ok: true }));
        }
        return res;
      }
    }

    const base = this._resolveEspHttpBase();
    const res = await fetch(`${base}${path}`, {
      method: m,
      headers: body !== null ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json().catch(() => ({ ok: true }));
  }

  async _espPostBinary(path, uint8Data) {
    const t = this.transport;
    if (t) {
      const fetchFn = t.espFetch || t.fetchEsp || t.apiFetch || t.request;
      if (typeof fetchFn === 'function') {
        return await fetchFn.call(t, path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: uint8Data,
        });
      }
    }
    const base = this._resolveEspHttpBase();
    return await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: uint8Data,
    });
  }

  _resolveEspHttpBase() {
    const t = this.transport;
    if (t) {
      if (typeof t.getEspBaseUrl === 'function') return t.getEspBaseUrl().replace(/\/+$/, '');
      if (typeof t.getApiBaseUrl === 'function') return t.getApiBaseUrl().replace(/\/+$/, '');
      const st = typeof t.getState === 'function' ? t.getState() : t;
      if (st.mode === 'direct' && st.directUrl) {
        return String(st.directUrl).replace(/\/+$/, '');
      }
      if (st.bridgeUrl) return `${String(st.bridgeUrl).replace(/\/+$/, '')}/esp`;
    }
    return 'http://127.0.0.1:8787/esp';
  }

  _getAudioWsUrl() {
    const t = this.transport;
    if (t && typeof t.getAudioWsUrl === 'function') {
      return t.getAudioWsUrl();
    }
    const base = this._resolveEspHttpBase();
    const isHttpsPage =
      typeof window !== 'undefined' && window.location?.protocol === 'https:';
    if (base.endsWith('/esp')) {
      return base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:').replace(/\/esp$/, '/ws/audio');
    }
    try {
      const u = new URL(base);
      const isLoopback =
        u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
      if (u.protocol === 'https:') {
        return `wss://${u.host}/ws/audio`;
      }
      if (isHttpsPage && !isLoopback) {
        return null;
      }
      return `ws://${u.hostname}:81/ws/audio`;
    } catch {
      return 'ws://127.0.0.1:8787/ws/audio';
    }
  }

  async _ensureAudioWs() {
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      return this._ws;
    }
    if (Date.now() < this._wsFailedUntil) {
      return null;
    }
    if (this._wsConnecting) {
      return await this._wsConnecting;
    }

    const url = this._getAudioWsUrl();
    if (!url) return null;

    this._wsConnecting = new Promise((resolve) => {
      let settled = false;
      const done = (ws) => {
        if (!settled) {
          settled = true;
          this._wsConnecting = null;
          resolve(ws);
        }
      };

      try {
        const ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';

        const timeout = setTimeout(() => {
          try { ws.close(); } catch {}
          this._wsFailedUntil = Date.now() + 4000;
          done(null);
        }, 2500);

        ws.onopen = () => {
          clearTimeout(timeout);
          this._ws = ws;
          this._wsFailedUntil = 0;
          this.log(`Audio WS connected: ${url}`);
          done(ws);
        };

        ws.onerror = () => {
          clearTimeout(timeout);
          this._wsFailedUntil = Date.now() + 4000;
          if (this._ws === ws) this._ws = null;
          done(null);
        };

        ws.onclose = () => {
          clearTimeout(timeout);
          if (this._ws === ws) this._ws = null;
          done(null);
        };
      } catch {
        this._wsFailedUntil = Date.now() + 5000;
        done(null);
      }
    });

    return await this._wsConnecting;
  }

  _closeAudioWs() {
    if (this._ws) {
      try { this._ws.close(); } catch {}
      this._ws = null;
    }
  }

  _sendPcmChunk(chunk) {
    if (!chunk || chunk.byteLength === 0) return;
    this._pcmSentChunks++;

    // Fast path: open Binary WebSocket
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      // Backpressure guard: drop oldest/skip if socket queue exceeds ~8 chunks (512ms)
      if (this._ws.bufferedAmount < CHUNK_SIZE * 8) {
        try {
          this._ws.send(chunk);
          return;
        } catch {
          this._closeAudioWs();
        }
      } else {
        return;
      }
    } else if (!this._wsConnecting && Date.now() >= this._wsFailedUntil) {
      // Trigger non-blocking WS reconnect in background
      this._ensureAudioWs();
    }

    // Fallback: HTTP POST /api/audio/pcm (throttled to avoid request pile-up)
    if (this._httpInFlight >= 2) return;
    this._httpInFlight++;
    const payload = chunk.slice();
    this._espPostBinary('/api/audio/pcm', payload)
      .catch(() => {})
      .finally(() => {
        this._httpInFlight = Math.max(0, this._httpInFlight - 1);
      });
  }

  // ---------------------------------------------------------------------------
  // 1. HW-508 Hardware Configuration
  // ---------------------------------------------------------------------------

  _bindHardwareConfig() {
    const markDirty = () => {
      this._cfgDirtyUntil = Date.now() + 6000;
    };

    if (this.el.pinSel) this.el.pinSel.addEventListener('change', markDirty);
    if (this.el.diffPinSel) this.el.diffPinSel.addEventListener('change', markDirty);
    if (this.el.chkDiff) this.el.chkDiff.addEventListener('change', markDirty);
    if (this.el.chkBoost) {
      this.el.chkBoost.addEventListener('change', () => {
        markDirty();
        this._updateLiveMicGain();
      });
    }
    if (this.el.rngVol) {
      this.el.rngVol.addEventListener('input', () => {
        markDirty();
        this._updateVolumeLabel();
        this._updateLiveMicGain();
      });
    }
    if (this.el.btnSaveCfg) {
      this.el.btnSaveCfg.addEventListener('click', () => this.saveHardwareConfig());
    }
  }

  _updateVolumeLabel() {
    if (!this.el.rngVol || !this.el.volVal) return;
    const val = Number(this.el.rngVol.value);
    const max = Number(this.el.rngVol.max) || 100;
    const pct = max <= 1 ? Math.round(val * 100) : Math.round((val / max) * 100);
    this.el.volVal.textContent = `${pct}%`;
  }

  _getNormalizedVolume() {
    if (!this.el.rngVol) return 1.0;
    const val = Number(this.el.rngVol.value);
    const max = Number(this.el.rngVol.max) || 100;
    return clamp(val / max, 0, 1);
  }

  _getActiveSampleRate() {
    return this._audioBackend === 'pwm' ? PWM_SAMPLE_RATE : I2S_SAMPLE_RATE;
  }

  _getActiveChunkSamples() {
    return this._audioBackend === 'pwm' ? 512 : CHUNK_SIZE;
  }

  _getConfigPayload() {
    const backend = this.el.backendSel ? String(this.el.backendSel.value || 'i2s') : 'i2s';
    this._audioBackend = backend === 'pwm' ? 'pwm' : 'i2s';
    const pin = this.el.pinSel ? parseInt(this.el.pinSel.value, 10) : 13;
    const diffPin = this.el.diffPinSel ? parseInt(this.el.diffPinSel.value, 10) : 12;
    const differential = this.el.chkDiff ? Boolean(this.el.chkDiff.checked) : false;
    const boost = this.el.chkBoost ? Boolean(this.el.chkBoost.checked) : true;
    const volMax = this.el.rngVol ? (Number(this.el.rngVol.max) || 100) : 100;
    const volRaw = this.el.rngVol ? Number(this.el.rngVol.value) : 100;
    const volume = volMax <= 1 ? Math.round(volRaw * 100) : Math.round((volRaw / volMax) * 100);

    return {
      backend: this._audioBackend,
      pin: Number.isFinite(pin) ? pin : 13,
      diff_pin: Number.isFinite(diffPin) ? diffPin : 12,
      differential,
      volume: clamp(volume, 0, 100),
      boost,
      sample_rate: this._getActiveSampleRate(),
    };
  }

  async saveHardwareConfig() {
    const cfg = this._getConfigPayload();
    try {
      if (this.el.btnSaveCfg) this.el.btnSaveCfg.disabled = true;
      await this._espJson('/api/audio/config', cfg, 'POST');
      this._cfgDirtyUntil = 0;
      const modeLabel =
        cfg.backend === 'i2s'
          ? 'ES7148+PAM8403 I2S Hi-Fi (16 кГц)'
          : cfg.differential
            ? `HW-508 GPIO ${cfg.pin}+${cfg.diff_pin} (+6dB)`
            : `HW-508 GPIO ${cfg.pin}`;
      this.toast(`Аудио сохранено: ${modeLabel}, громкость ${cfg.volume}%`, 'success');
      this.log(`Audio config saved: ${JSON.stringify(cfg)}`);
    } catch (err) {
      this.toast(`Ошибка сохранения аудио: ${err.message}`, 'error');
    } finally {
      if (this.el.btnSaveCfg) this.el.btnSaveCfg.disabled = false;
    }
  }

  /**
   * Syncs audio hardware telemetry from GET /api/status
   */
  syncFromStatus(status) {
    const a = status?.audio;
    if (!a) return;

    if (this.el.bufPct && typeof a.buffer_pct === 'number') {
      this.el.bufPct.textContent = `${Math.round(a.buffer_pct)}%`;
    }
    if (this.el.micStatus && !this._micActive && !this._musicPlaying && a.mode) {
      this.el.micStatus.textContent = a.mode;
    }

    // Do not overwrite user inputs while they are actively editing
    if (Date.now() < this._cfgDirtyUntil) return;

    if (this.el.backendSel && typeof a.backend === 'string' && document.activeElement !== this.el.backendSel) {
      this.el.backendSel.value = a.backend;
      this._audioBackend = a.backend === 'pwm' ? 'pwm' : 'i2s';
    }
    if (this.el.pinSel && typeof a.pin === 'number' && document.activeElement !== this.el.pinSel) {
      this.el.pinSel.value = String(a.pin);
    }
    if (this.el.diffPinSel && typeof a.diff_pin === 'number' && document.activeElement !== this.el.diffPinSel) {
      this.el.diffPinSel.value = String(a.diff_pin);
    }
    if (this.el.chkDiff && typeof a.differential === 'boolean') {
      this.el.chkDiff.checked = a.differential;
    }
    if (this.el.chkBoost && typeof a.boost === 'boolean') {
      this.el.chkBoost.checked = a.boost;
    }
    if (this.el.rngVol && typeof a.volume === 'number' && document.activeElement !== this.el.rngVol) {
      const max = Number(this.el.rngVol.max) || 100;
      const scaled = max <= 1 ? (a.volume / 100) : Math.round((a.volume / 100) * max);
      this.el.rngVol.value = String(scaled);
      this._updateVolumeLabel();
    }
  }

  // Alias for compatibility
  updateStatus(status) {
    this.syncFromStatus(status);
  }

  // ---------------------------------------------------------------------------
  // 2. Live Microphone Intercom (PTT + Continuous)
  // ---------------------------------------------------------------------------

  _bindMicControls() {
    const ptt = this.el.btnMicPtt;
    const tog = this.el.btnMicToggle;

    if (ptt) {
      ptt.addEventListener('contextmenu', (e) => e.preventDefault());
      const startPtt = (e) => {
        e.preventDefault();
        if (this._micActive && this._micMode === 'continuous') return;
        this.startMic('ptt');
      };
      const stopPtt = (e) => {
        if (this._micActive && this._micMode === 'ptt') {
          e?.preventDefault?.();
          this.stopMic();
        }
      };

      ptt.addEventListener('pointerdown', startPtt);
      ptt.addEventListener('pointerup', stopPtt);
      ptt.addEventListener('pointerleave', stopPtt);
      ptt.addEventListener('pointercancel', stopPtt);
      window.addEventListener('blur', stopPtt);
    }

    if (tog) {
      tog.addEventListener('click', () => {
        if (this._micActive && this._micMode === 'continuous') {
          this.stopMic();
        } else {
          this.startMic('continuous');
        }
      });
    }

    if (this.el.rngMicGain) {
      this.el.rngMicGain.addEventListener('input', () => {
        this._updateMicGainLabel();
        this._updateLiveMicGain();
      });
    }

    if (this.el.chkPiezoEq) {
      this.el.chkPiezoEq.addEventListener('change', () => {
        this._updateLivePiezoEq();
      });
    }
  }

  _updateMicGainLabel() {
    if (!this.el.rngMicGain || !this.el.valMicGain) return;
    const g = parseFloat(this.el.rngMicGain.value);
    this.el.valMicGain.textContent = `${(Number.isFinite(g) ? g : 1.5).toFixed(1)}×`;
  }

  _computeMicGain() {
    const vol = this._getNormalizedVolume();
    const boost = this.el.chkBoost ? this.el.chkBoost.checked : true;
    const sliderGain = this.el.rngMicGain ? parseFloat(this.el.rngMicGain.value) : 1.5;
    const baseGain = Number.isFinite(sliderGain) ? sliderGain : 1.5;
    return clamp(baseGain * Math.max(0.25, vol) * (boost ? 1.8 : 1.15), 0.1, 6.0);
  }

  _updateLiveMicGain() {
    if (this._micGainNode && this._micCtx) {
      this._micGainNode.gain.setTargetAtTime(this._computeMicGain(), this._micCtx.currentTime, 0.02);
    }
  }

  _updateLivePiezoEq() {
    if (!this._micCtx) return;
    const enabled = this.el.chkPiezoEq ? this.el.chkPiezoEq.checked : true;
    const now = this._micCtx.currentTime;
    if (this._micHighpassNode) {
      this._micHighpassNode.frequency.setTargetAtTime(enabled ? 350 : 60, now, 0.02);
    }
    if (this._micPeakNode) {
      this._micPeakNode.gain.setTargetAtTime(enabled ? 12 : 0, now, 0.02);
    }
  }

  async startMic(mode = 'continuous') {
    if (this._micActive) return;

    // Stop music playback if running so streams don't collide
    if (this._musicPlaying) {
      this.stopMusic(false);
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.toast('Микрофон недоступен (требуется HTTPS или localhost)', 'error');
      return;
    }

    this._micActive = true;
    this._micMode = mode;
    this._setMicUiState(true, mode);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });

      // Guard if user released PTT while awaiting mic permission
      if (!this._micActive) {
        stream.getTracks().forEach((tr) => tr.stop());
        return;
      }

      this._micStream = stream;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      this._micCtx = ctx;
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      // Open binary WS in parallel (HTTP fallback activates automatically if WS fails)
      this._ensureAudioWs();

      const source = ctx.createMediaStreamSource(stream);

      const eqEnabled = this.el.chkPiezoEq ? this.el.chkPiezoEq.checked : true;

      // 1. Highpass 350 Hz (removes low rumble that HW-508 piezo cannot reproduce)
      const highpass = ctx.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = eqEnabled ? 350 : 60;
      highpass.Q.value = 0.707;
      this._micHighpassNode = highpass;

      // 2. Piezo Resonance Peak +12 dB @ 2500 Hz
      const piezoPeak = ctx.createBiquadFilter();
      piezoPeak.type = 'peaking';
      piezoPeak.frequency.value = 2500;
      piezoPeak.Q.value = 1.4;
      piezoPeak.gain.value = eqEnabled ? 12 : 0;
      this._micPeakNode = piezoPeak;

      // 3. DynamicsCompressor (loudness maximizer for voice)
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -24;
      compressor.knee.value = 12;
      compressor.ratio.value = 10;
      compressor.attack.value = 0.003;
      compressor.release.value = 0.08;

      // 4. Gain boost
      const gainNode = ctx.createGain();
      gainNode.gain.value = this._computeMicGain();
      this._micGainNode = gainNode;

      // 5. Analyser for real-time Oscilloscope + VU meter
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.65;
      this._micAnalyser = analyser;

      // Connect DSP chain
      source.connect(highpass);
      highpass.connect(piezoPeak);
      piezoPeak.connect(compressor);
      compressor.connect(gainNode);
      gainNode.connect(analyser);

      // 6. Downsample to 8000 Hz uint8 PCM in 512-byte chunks (64ms)
      this._resampleCarry = 0;
      this._chunkPos = 0;
      await this._attachMicCaptureNode(ctx, analyser);

      this.log(`Mic intercom started (${mode}, ${ctx.sampleRate}Hz -> 8000Hz uint8 PCM)`);
      if (mode === 'continuous') {
        this.toast('Микрофонный интерком активен (8 kHz PCM -> HW-508)', 'info');
      }
    } catch (err) {
      this.stopMic(false);
      this.toast(`Ошибка микрофона: ${err.message}`, 'error');
    }
  }

  async _attachMicCaptureNode(ctx, inputNode) {
    const silentSink = ctx.createGain();
    silentSink.gain.value = 0;
    silentSink.connect(ctx.destination);

    // Prefer AudioWorkletNode via inline Blob URL; fallback to ScriptProcessorNode
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        const workletCode = `
          class Pcm8kCaptureProcessor extends AudioWorkletProcessor {
            process(inputs) {
              const ch = inputs[0] && inputs[0][0];
              if (ch && ch.length) {
                this.port.postMessage(ch.slice());
              }
              return true;
            }
          }
          registerProcessor('pcm8k-capture-processor', Pcm8kCaptureProcessor);
        `;
        const blob = new Blob([workletCode], { type: 'application/javascript' });
        this._micWorkletUrl = URL.createObjectURL(blob);
        await ctx.audioWorklet.addModule(this._micWorkletUrl);
        if (!this._micActive) return;

        const workletNode = new AudioWorkletNode(ctx, 'pcm8k-capture-processor');
        workletNode.port.onmessage = (e) => {
          if (this._micActive && e.data) {
            this._ingestMicFloatBlock(e.data, ctx.sampleRate);
          }
        };
        inputNode.connect(workletNode);
        workletNode.connect(silentSink);
        this._micProcessor = workletNode;
        return;
      } catch {
        // Fallback to ScriptProcessorNode below
      }
    }

    const sp = ctx.createScriptProcessor(2048, 1, 1);
    sp.onaudioprocess = (ev) => {
      if (!this._micActive) return;
      const samples = ev.inputBuffer.getChannelData(0);
      this._ingestMicFloatBlock(samples, ctx.sampleRate);
    };
    inputNode.connect(sp);
    sp.connect(silentSink);
    this._micProcessor = sp;
  }

  _ingestMicFloatBlock(samples, srcRate) {
    const sr = this._getActiveSampleRate();
    const chunkSamples = this._getActiveChunkSamples();
    const step = srcRate / sr;
    let pos = this._resampleCarry;
    const len = samples.length;

    while (pos < len) {
      const i0 = Math.floor(pos);
      const i1 = i0 + 1 < len ? i0 + 1 : i0;
      const frac = pos - i0;
      const sample = samples[i0] * (1 - frac) + samples[i1] * frac;
      const shaped = Math.tanh(sample * 1.1);
      const i16 = clamp(Math.round(shaped * 32767), -32768, 32767);

      this._chunkBuf[this._chunkPos++] = i16;
      if (this._chunkPos >= chunkSamples) {
        const wire = packPcmWireFrame(
          this._chunkBuf.subarray(0, chunkSamples),
          this._audioBackend === 'i2s'
        );
        this._sendPcmChunk(wire);
        this._chunkPos = 0;
      }
      pos += step;
    }

    this._resampleCarry = pos - len;
  }

  stopMic(sendStopToEsp = true) {
    const wasActive = this._micActive;
    this._micActive = false;
    this._micMode = null;
    this._setMicUiState(false, null);

    if (this._micProcessor) {
      try { this._micProcessor.disconnect(); } catch {}
      this._micProcessor = null;
    }
    if (this._micWorkletUrl) {
      URL.revokeObjectURL(this._micWorkletUrl);
      this._micWorkletUrl = null;
    }
    if (this._micStream) {
      this._micStream.getTracks().forEach((tr) => tr.stop());
      this._micStream = null;
    }
    if (this._micCtx) {
      this._micCtx.close().catch(() => {});
      this._micCtx = null;
    }
    this._micAnalyser = null;
    this._micGainNode = null;
    this._micHighpassNode = null;
    this._micPeakNode = null;
    this._chunkPos = 0;
    this._resampleCarry = 0;
    this._setVuLevel(0);

    if (wasActive && sendStopToEsp) {
      this._espJson('/api/audio/stop', {}, 'POST').catch(() => {});
    }
  }

  _setMicUiState(active, mode) {
    if (this.el.btnMicPtt) {
      this.el.btnMicPtt.classList.toggle('active', active && mode === 'ptt');
      this.el.btnMicPtt.classList.toggle('recording', active && mode === 'ptt');
    }
    if (this.el.btnMicToggle) {
      this.el.btnMicToggle.classList.toggle('active', active && mode === 'continuous');
      this.el.btnMicToggle.classList.toggle('recording', active && mode === 'continuous');
      this.el.btnMicToggle.setAttribute('aria-pressed', String(active && mode === 'continuous'));
    }
    if (this.el.micStatus) {
      this.el.micStatus.textContent = active
        ? (mode === 'ptt' ? 'PTT В ЭФИРЕ' : 'ИНТЕРКОМ АКТИВЕН')
        : 'Микрофон выключен';
      this.el.micStatus.classList.toggle('is-live', active);
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Music / Audio File Streamer (MP3/WAV/OGG/M4A -> 8kHz uint8 PCM)
  // ---------------------------------------------------------------------------

  _bindMusicStreamer() {
    const { fileInput, dropZone, btnMusicPlay, btnMusicStop, progressBar } = this.el;

    if (fileInput) {
      fileInput.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (file) this.loadAudioFile(file);
      });
    }

    if (dropZone) {
      const prevent = (e) => {
        e.preventDefault();
        e.stopPropagation();
      };
      ['dragenter', 'dragover'].forEach((ev) => {
        dropZone.addEventListener(ev, (e) => {
          prevent(e);
          dropZone.classList.add('dragover', 'drag-over');
        });
      });
      ['dragleave', 'drop'].forEach((ev) => {
        dropZone.addEventListener(ev, (e) => {
          prevent(e);
          dropZone.classList.remove('dragover', 'drag-over');
        });
      });
      dropZone.addEventListener('drop', (e) => {
        const file = e.dataTransfer?.files?.[0];
        if (file) this.loadAudioFile(file);
      });
      dropZone.addEventListener('click', (e) => {
        if (e.target === fileInput || e.target.closest('button')) return;
        if (fileInput) fileInput.click();
      });
    }

    if (btnMusicPlay) {
      btnMusicPlay.addEventListener('click', () => {
        if (!this._musicPcm) {
          if (fileInput) fileInput.click();
          else this.toast('Сначала выберите аудиофайл (MP3, WAV, OGG, M4A)', 'warning');
          return;
        }
        if (this._musicPlaying) {
          this.pauseMusic();
        } else {
          this.playMusic();
        }
      });
    }

    if (btnMusicStop) {
      btnMusicStop.addEventListener('click', () => this.stopMusic(true));
    }

    // Seeking support on #musicProgressBar (works for <input type="range">, <progress>, or <div>)
    if (progressBar) {
      if (progressBar.tagName === 'INPUT') {
        progressBar.addEventListener('input', () => {
          if (!this._musicPcm) return;
          const max = Number(progressBar.max) || 100;
          const pct = clamp(Number(progressBar.value) / max, 0, 1);
          this._musicOffset = Math.floor((pct * this._musicPcm.length) / CHUNK_SIZE) * CHUNK_SIZE;
          this._updateMusicUi();
        });
      } else {
        const seekHost = progressBar.parentElement || progressBar;
        seekHost.style.cursor = 'pointer';
        seekHost.addEventListener('click', (e) => {
          if (!this._musicPcm) return;
          const rect = seekHost.getBoundingClientRect();
          if (rect.width <= 0) return;
          const pct = clamp((e.clientX - rect.left) / rect.width, 0, 1);
          this._musicOffset = Math.floor((pct * this._musicPcm.length) / CHUNK_SIZE) * CHUNK_SIZE;
          this._updateMusicUi();
        });
      }
    }
  }

  async loadAudioFile(file) {
    this.stopMusic(false);
    this._musicName = file.name;
    if (this.el.musicFileName) {
      this.el.musicFileName.textContent = `Обработка: ${file.name}...`;
    }
    if (this.el.timeText) {
      this.el.timeText.textContent = 'Декодирование...';
    }

    try {
      const arrayBuf = await file.arrayBuffer();
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const decodeCtx = new AudioCtx();
      let decoded;
      try {
        decoded = await decodeCtx.decodeAudioData(arrayBuf.slice(0));
      } finally {
        decodeCtx.close().catch(() => {});
      }

      // Apply Piezo EQ + Loudness Maximizer in OfflineAudioContext
      const pcm = await this._processBufferForPiezo(decoded);
      this._musicPcm = pcm;
      this._musicDurationS = pcm.length / this._getActiveSampleRate();
      this._musicOffset = 0;

      if (this.el.musicFileName) {
        this.el.musicFileName.textContent = `${file.name} (${formatTime(this._musicDurationS)})`;
      }
      if (this.el.dropZone) {
        const label = this.el.dropZone.querySelector('.drop-label, .drop-title, span, p');
        if (label && !this.el.musicFileName) {
          label.textContent = `${file.name} — ${formatTime(this._musicDurationS)} (8 kHz PCM готов)`;
        }
      }

      this._updateMusicUi();
      this.toast(`Готово к трансляции: ${file.name} (${formatTime(this._musicDurationS)})`, 'success');
      this.log(`Decoded audio "${file.name}": ${pcm.length} bytes @ 8kHz (${this._musicDurationS.toFixed(1)}s)`);
    } catch (err) {
      this._musicPcm = null;
      if (this.el.timeText) this.el.timeText.textContent = '00:00 / 00:00';
      this.toast(`Не удалось декодировать аудио: ${err.message}`, 'error');
    }
  }

  async _processBufferForPiezo(audioBuffer) {
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const duration = audioBuffer.duration;

    // Mix down to mono first
    const monoLen = audioBuffer.length;
    const monoBuf = new Float32Array(monoLen);
    const numCh = audioBuffer.numberOfChannels;
    for (let c = 0; c < numCh; c++) {
      const ch = audioBuffer.getChannelData(c);
      for (let i = 0; i < monoLen; i++) {
        monoBuf[i] += ch[i] / numCh;
      }
    }

    // Try rendering directly at 8000 Hz; fallback to 24000 Hz if browser restricts sample rate
    let rendered;
    let renderRate = TARGET_SAMPLE_RATE;
    const tryRender = async (rate) => {
      const frames = Math.max(1, Math.ceil(duration * rate));
      const offline = new OfflineCtx(1, frames, rate);
      const srcBuf = offline.createBuffer(1, monoLen, audioBuffer.sampleRate);
      srcBuf.getChannelData(0).set(monoBuf);

      const src = offline.createBufferSource();
      src.buffer = srcBuf;

      // Highpass 350 Hz (cut inaudible bass that distorts piezo)
      const hp = offline.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 350;
      hp.Q.value = 0.707;

      // Piezo resonance peak +10 dB @ 2500 Hz
      const peak = offline.createBiquadFilter();
      peak.type = 'peaking';
      peak.frequency.value = 2500;
      peak.Q.value = 1.2;
      peak.gain.value = 10;

      // Presence boost @ 1600 Hz
      const mid = offline.createBiquadFilter();
      mid.type = 'peaking';
      mid.frequency.value = 1600;
      mid.Q.value = 1.0;
      mid.gain.value = 4;

      // Loudness maximizer compressor
      const comp = offline.createDynamicsCompressor();
      comp.threshold.value = -26;
      comp.knee.value = 10;
      comp.ratio.value = 12;
      comp.attack.value = 0.002;
      comp.release.value = 0.06;

      // Makeup gain
      const makeup = offline.createGain();
      makeup.gain.value = 2.4;

      src.connect(hp);
      hp.connect(mid);
      mid.connect(peak);
      peak.connect(comp);
      comp.connect(makeup);
      makeup.connect(offline.destination);

      src.start(0);
      return await offline.startRendering();
    };

    const targetRate = this._getActiveSampleRate();
    try {
      rendered = await tryRender(targetRate);
      renderRate = targetRate;
    } catch {
      renderRate = Math.min(24000, audioBuffer.sampleRate);
      rendered = await tryRender(renderRate);
    }

    const ch0 = rendered.getChannelData(0);

    // Peak normalization before soft-clip quantization
    let peakVal = 0.001;
    for (let i = 0; i < ch0.length; i++) {
      const a = Math.abs(ch0[i]);
      if (a > peakVal) peakVal = a;
    }
    const boost = this.el.chkBoost && this.el.chkBoost.checked ? 1.35 : 1.0;
    const normGain = (1.0 / peakVal) * boost;

    return floatToInt16Pcm(ch0, renderRate, targetRate, normGain);
  }

  async playMusic() {
    if (!this._musicPcm || this._musicPcm.length === 0) return;
    if (this._micActive) this.stopMic(false);

    if (this._musicOffset >= this._musicPcm.length) {
      this._musicOffset = 0;
    }

    this._musicPlaying = true;
    this._updateMusicUi();

    await this._ensureAudioWs();
    if (!this._musicPlaying) return;

    // Prime 2 chunks immediately so ESP32 ring buffer starts smoothly without underrun
    this._pumpMusicChunk();
    if (this._musicPlaying) this._pumpMusicChunk();

    this._musicNextTick = performance.now() + CHUNK_INTERVAL_MS;
    this._scheduleMusicTick();
    this.log(`Music streaming started: ${this._musicName}`);
  }

  _scheduleMusicTick() {
    if (!this._musicPlaying) return;
    const now = performance.now();
    const delay = Math.max(4, this._musicNextTick - now);

    this._musicTimer = setTimeout(() => {
      if (!this._musicPlaying) return;
      this._pumpMusicChunk();
      this._musicNextTick += CHUNK_INTERVAL_MS;
      // Avoid burst catch-up if tab was backgrounded
      if (performance.now() - this._musicNextTick > CHUNK_INTERVAL_MS * 3) {
        this._musicNextTick = performance.now() + CHUNK_INTERVAL_MS;
      }
      this._scheduleMusicTick();
    }, delay);
  }

  _pumpMusicChunk() {
    if (!this._musicPcm || !this._musicPlaying) return;
    if (this._musicOffset >= this._musicPcm.length) {
      this.stopMusic(true);
      this.toast(`Воспроизведение завершено: ${this._musicName}`, 'info');
      return;
    }

    const chunkSamples = this._getActiveChunkSamples();
    const end = Math.min(this._musicOffset + chunkSamples, this._musicPcm.length);
    let slice;
    if (end - this._musicOffset === chunkSamples) {
      slice = this._musicPcm.subarray(this._musicOffset, end);
    } else {
      slice = new Int16Array(chunkSamples);
      slice.set(this._musicPcm.subarray(this._musicOffset, end), 0);
    }

    const wire = packPcmWireFrame(slice, this._audioBackend === 'i2s');
    this._musicOffset = end;
    this._musicLastChunk = wire;
    this._sendPcmChunk(wire);
    this._updateMusicUi();
  }

  pauseMusic() {
    this._musicPlaying = false;
    if (this._musicTimer) {
      clearTimeout(this._musicTimer);
      this._musicTimer = null;
    }
    this._musicLastChunk = null;
    this._setVuLevel(0);
    this._updateMusicUi();
    this._espJson('/api/audio/stop', {}, 'POST').catch(() => {});
  }

  stopMusic(sendStopToEsp = true) {
    const wasPlaying = this._musicPlaying;
    this._musicPlaying = false;
    if (this._musicTimer) {
      clearTimeout(this._musicTimer);
      this._musicTimer = null;
    }
    this._musicOffset = 0;
    this._musicLastChunk = null;
    this._setVuLevel(0);
    this._updateMusicUi();

    if (wasPlaying && sendStopToEsp) {
      this._espJson('/api/audio/stop', {}, 'POST').catch(() => {});
    }
  }

  _updateMusicUi() {
    const sr = this._getActiveSampleRate();
    const curS = this._musicOffset / sr;
    const durS = this._musicDurationS || 0;
    const pct = durS > 0 ? clamp((curS / durS) * 100, 0, 100) : 0;

    if (this.el.timeText) {
      this.el.timeText.textContent = `${formatTime(curS)} / ${formatTime(durS)}`;
    }

    if (this.el.progressBar) {
      const pb = this.el.progressBar;
      if (pb.tagName === 'INPUT') {
        const max = Number(pb.max) || 100;
        pb.value = String((pct / 100) * max);
      } else if (pb.tagName === 'PROGRESS') {
        pb.max = 100;
        pb.value = pct;
      } else {
        pb.style.width = `${pct.toFixed(1)}%`;
      }
    }

    if (this.el.btnMusicPlay) {
      this.el.btnMusicPlay.classList.toggle('active', this._musicPlaying);
      if (this.el.btnMusicPlay.dataset.playLabel || this.el.btnMusicPlay.dataset.pauseLabel) {
        this.el.btnMusicPlay.textContent = this._musicPlaying
          ? (this.el.btnMusicPlay.dataset.pauseLabel || 'Пауза')
          : (this.el.btnMusicPlay.dataset.playLabel || 'Играть');
      } else {
        this.el.btnMusicPlay.textContent = this._musicPlaying ? '⏸ Пауза' : '▶ Играть';
      }
    }

    if (this.el.micStatus && this._musicPlaying) {
      this.el.micStatus.textContent = 'МУЗЫКА В ЭФИРЕ';
    } else if (this.el.micStatus && !this._micActive && !this._musicPlaying) {
      this.el.micStatus.textContent = 'Микрофон выключен';
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Max-Loud Sirens & Melodies
  // ---------------------------------------------------------------------------

  _bindSirensAndMelodies() {
    // Delegate for [data-siren] buttons
    document.querySelectorAll('[data-siren]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pattern = btn.dataset.siren || btn.dataset.pattern;
        if (pattern) this.playSiren(pattern);
      });
    });

    // Delegate for [data-melody] buttons
    document.querySelectorAll('[data-melody]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const melody = btn.dataset.melody;
        if (melody) this.playMelody(melody);
      });
    });
  }

  async playSiren(pattern) {
    if (this._micActive) this.stopMic(false);
    if (this._musicPlaying) this.stopMusic(false);

    const preset = { ...(SIREN_PRESETS[pattern] || { pattern, duration_ms: 5000, freq_min: 1800, freq_max: 3200 }) };
    if (pattern === 'resonant' || pattern === 'sos') {
      const freq = this.getResonantFreq();
      preset.freq_min = freq;
      preset.freq_max = freq;
    }

    try {
      await this._espJson('/api/audio/siren', preset, 'POST');
      this.toast(`Сирена запущена: ${pattern.toUpperCase()}`, 'info');
      this.log(`Siren triggered: ${JSON.stringify(preset)}`);
    } catch (err) {
      this.toast(`Ошибка сирены: ${err.message}`, 'error');
    }
  }

  async playMelody(melody) {
    if (this._micActive) this.stopMic(false);
    if (this._musicPlaying) this.stopMusic(false);

    try {
      await this._espJson('/api/audio/siren', { melody }, 'POST');
      this.toast(`Мелодия: ${melody}`, 'info');
      this.log(`Melody triggered: ${melody}`);
    } catch (err) {
      this.toast(`Ошибка мелодии: ${err.message}`, 'error');
    }
  }

  // ---------------------------------------------------------------------------
  // 5. Resonance Frequency Slider & Interactive Piano
  // ---------------------------------------------------------------------------

  getResonantFreq() {
    const val = this.el.rngToneFreq ? parseInt(this.el.rngToneFreq.value, 10) : 2700;
    return Number.isFinite(val) ? val : 2700;
  }

  _updateToneFreqLabel() {
    if (!this.el.toneFreqVal) return;
    this.el.toneFreqVal.textContent = `${this.getResonantFreq()} Гц`;
  }

  _bindToneAndPiano() {
    const rng = this.el.rngToneFreq;
    if (rng) {
      rng.addEventListener('input', () => {
        this._updateToneFreqLabel();
      });
      rng.addEventListener('change', () => {
        this._updateToneFreqLabel();
        // Play a brief audible resonance test pulse on slider release
        this.playTone(this.getResonantFreq(), 280);
      });
    }

    if (this.el.btnTonePlay) {
      this.el.btnTonePlay.addEventListener('click', () => {
        this.playTone(this.getResonantFreq(), 1500);
      });
    }

    if (this.el.btnToneSweep) {
      this.el.btnToneSweep.addEventListener('click', () => {
        this.playSiren('sweep');
      });
    }

    document.querySelectorAll('[data-tone]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const freq = parseInt(btn.dataset.tone, 10) || this.getResonantFreq();
        const dur = parseInt(btn.dataset.duration || '600', 10);
        this.playTone(freq, dur);
      });
    });

    this._initPiano();
  }

  async playTone(freq, durationMs = 600) {
    const differential = this.el.chkDiff ? Boolean(this.el.chkDiff.checked) : false;
    try {
      await this._espJson('/api/audio/tone', {
        freq: clamp(Math.round(freq), 100, 10000),
        duration_ms: clamp(Math.round(durationMs), 50, 15000),
        duty: 50,
        differential,
      }, 'POST');
    } catch (err) {
      this.toast(`Ошибка тона: ${err.message}`, 'error');
    }
  }

  _initPiano() {
    const container = this.el.pianoKeys;
    if (!container) return;

    // If HTML did not pre-render keys, build an interactive 2-octave HW-508 piezo keyboard
    if (container.children.length === 0) {
      const whiteCount = PIANO_NOTES.filter((n) => !n.black).length;
      const whiteWidthPct = 100 / whiteCount;

      container.style.position = 'relative';
      container.style.display = 'flex';
      container.style.userSelect = 'none';
      container.style.touchAction = 'none';
      if (!container.style.minHeight) container.style.minHeight = '112px';

      let whiteIndex = 0;
      for (const n of PIANO_NOTES) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.freq = String(n.freq);
        btn.dataset.note = n.note;
        if (n.key) btn.dataset.kbd = n.key.toLowerCase();
        btn.title = `${n.note} (${n.freq} Hz)`;

        if (!n.black) {
          btn.className = 'piano-key white';
          btn.style.flex = '1 1 0';
          btn.style.height = '100%';
          btn.style.minHeight = '110px';
          btn.style.display = 'flex';
          btn.style.flexDirection = 'column';
          btn.style.justifyContent = 'flex-end';
          btn.style.alignItems = 'center';
          btn.style.paddingBottom = '6px';
          btn.style.fontSize = '10px';
          btn.style.borderRadius = '0 0 6px 6px';
          btn.innerHTML = `<span>${n.note}</span>`;
          container.appendChild(btn);
          whiteIndex++;
        } else {
          btn.className = 'piano-key black';
          btn.style.position = 'absolute';
          btn.style.top = '0';
          btn.style.left = `calc(${whiteIndex * whiteWidthPct}% - ${whiteWidthPct * 0.32}%)`;
          btn.style.width = `${whiteWidthPct * 0.64}%`;
          btn.style.height = '62%';
          btn.style.zIndex = '2';
          btn.style.display = 'flex';
          btn.style.justifyContent = 'center';
          btn.style.alignItems = 'flex-end';
          btn.style.paddingBottom = '4px';
          btn.style.fontSize = '9px';
          btn.style.borderRadius = '0 0 5px 5px';
          btn.innerHTML = `<span>${n.note.replace(/\d/, '')}</span>`;
          container.appendChild(btn);
        }
      }
    }

    const keys = container.querySelectorAll('[data-freq], .piano-key');
    keys.forEach((keyEl) => {
      const freq = parseFloat(keyEl.dataset.freq);
      if (!Number.isFinite(freq)) return;

      const press = (e) => {
        e.preventDefault();
        if (this._micActive) this.stopMic(false);
        if (this._musicPlaying) this.stopMusic(false);
        keyEl.classList.add('active', 'pressed');
        this._activePianoFreq = freq;
        if (this.el.rngToneFreq) {
          this.el.rngToneFreq.value = String(Math.round(freq));
          this._updateToneFreqLabel();
        }
        this.playTone(freq, 2500);
      };

      const release = () => {
        if (!keyEl.classList.contains('pressed')) return;
        keyEl.classList.remove('active', 'pressed');
        if (this._activePianoFreq === freq) {
          this._activePianoFreq = null;
          this._espJson('/api/audio/stop', {}, 'POST').catch(() => {});
        }
      };

      keyEl.addEventListener('pointerdown', press);
      keyEl.addEventListener('pointerup', release);
      keyEl.addEventListener('pointerleave', release);
      keyEl.addEventListener('pointercancel', release);
    });
  }

  // ---------------------------------------------------------------------------
  // 6. Stop All
  // ---------------------------------------------------------------------------

  _bindStopAll() {
    if (this.el.btnStopAll) {
      this.el.btnStopAll.addEventListener('click', () => this.stopAll());
    }
  }

  async stopAll() {
    this.stopMic(false);
    this.stopMusic(false);
    this._closeAudioWs();
    this._activePianoFreq = null;
    this._setVuLevel(0);

    try {
      await this._espJson('/api/audio/stop', {}, 'POST');
      this.toast('Аудио HW-508 остановлено', 'info');
      this.log('All audio stopped');
    } catch (err) {
      this.toast(`Ошибка остановки аудио: ${err.message}`, 'error');
    }
  }

  // ---------------------------------------------------------------------------
  // 7. Real-time Oscilloscope (#audioScopeCanvas) & VU Meter (#micVuBar)
  // ---------------------------------------------------------------------------

  _setVuLevel(pct) {
    const clamped = clamp(pct, 0, 100);
    this._vuLevel = clamped;
    const bar = this.el.micVuBar;
    if (!bar) return;

    if (bar.tagName === 'PROGRESS' || bar.tagName === 'METER') {
      bar.max = 100;
      bar.value = clamped;
    } else {
      bar.style.width = `${clamped.toFixed(1)}%`;
    }
    bar.classList.toggle('vu-high', clamped >= 75);
    bar.classList.toggle('vu-mid', clamped >= 40 && clamped < 75);
  }

  _startScopeLoop() {
    if (this._rafId) cancelAnimationFrame(this._rafId);

    const draw = () => {
      this._rafId = requestAnimationFrame(draw);

      let samples = null;
      let active = false;

      if (this._micActive && this._micAnalyser) {
        if (this._scopeBuf.length !== this._micAnalyser.fftSize) {
          this._scopeBuf = new Uint8Array(this._micAnalyser.fftSize);
        }
        this._micAnalyser.getByteTimeDomainData(this._scopeBuf);
        samples = this._scopeBuf;
        active = true;
      } else if (this._musicPlaying && this._musicLastChunk) {
        samples = this._musicLastChunk;
        active = true;
      }

      if (active && samples) {
        // Compute RMS VU level
        let sumSq = 0;
        for (let i = 0; i < samples.length; i++) {
          const norm = (samples[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / samples.length);
        const vuPct = clamp(rms * 240, 2, 100);
        this._setVuLevel(vuPct);
      } else if (this._vuLevel > 0.5) {
        this._setVuLevel(this._vuLevel * 0.82);
      } else if (this._vuLevel !== 0) {
        this._setVuLevel(0);
      }

      this._renderScopeCanvas(samples, active);
    };

    this._rafId = requestAnimationFrame(draw);
  }

  _renderScopeCanvas(samples, active) {
    const canvas = this.el.scopeCanvas;
    if (!canvas) return;
    // Skip drawing if canvas is hidden in an inactive tab
    if (canvas.offsetParent === null) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(120, Math.floor(rect.width));
    const h = Math.max(48, Math.floor(rect.height));

    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);

    // Background
    ctx.fillStyle = '#0b101b';
    ctx.fillRect(0, 0, w, h);

    // Subtle oscilloscope grid
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = w / 8; x < w; x += w / 8) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    ctx.moveTo(0, h / 4);
    ctx.lineTo(w, h / 4);
    ctx.moveTo(0, (3 * h) / 4);
    ctx.lineTo(w, (3 * h) / 4);
    ctx.stroke();

    // Center axis
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    // Waveform trace
    ctx.lineWidth = active ? 2 : 1.5;
    ctx.strokeStyle = this._micActive
      ? '#22d3ee'
      : this._musicPlaying
        ? '#34d399'
        : 'rgba(56, 189, 248, 0.35)';

    if (active) {
      ctx.shadowColor = this._micActive ? 'rgba(34, 211, 238, 0.55)' : 'rgba(52, 211, 153, 0.55)';
      ctx.shadowBlur = 8;
    }

    ctx.beginPath();
    if (active && samples && samples.length > 1) {
      const step = w / (samples.length - 1);
      for (let i = 0; i < samples.length; i++) {
        const y = ((255 - samples[i]) / 255) * (h - 8) + 4;
        if (i === 0) ctx.moveTo(0, y);
        else ctx.lineTo(i * step, y);
      }
    } else {
      ctx.moveTo(0, h / 2);
      ctx.lineTo(w, h / 2);
    }
    ctx.stroke();
    ctx.restore();
  }

  destroy() {
    this.stopMic(false);
    this.stopMusic(false);
    this._closeAudioWs();
    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }
}

export default AudioStudio;

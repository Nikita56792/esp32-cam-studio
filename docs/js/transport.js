/**
 * ESP32-CAM Studio — Exclusive Auto-Pairing & Auto-Reconnection Transport Layer
 *
 * Connection priority:
 *   1. Local Mac Bridge (http://127.0.0.1:8787) -> /bridge/health + /ws/events
 *   2. URL query (?bridge=... / ?esp=...) or saved localStorage custom URL
 *   3. Direct LAN mode -> /api/identity strictly verified against DEVICE_ID & TARGET_MAC
 *
 * Dispatches CustomEvents on itself (extends EventTarget):
 *   - 'state' : { detail: transportStateSnapshot }
 *   - 'event' : { detail: { type, ... } }
 */

import {
  DEVICE_CONFIG,
  STORAGE_KEYS,
  normalizeMac,
  matchesDeviceIdentity,
} from './config.js';

const RECONNECT_SCHEDULE_MS = [500, 1000, 1500, 2500, 4000, 6000, 8000];
const DEFAULT_FETCH_TIMEOUT_MS = 12000;
const PROBE_TIMEOUT_BRIDGE_MS = 1800;
const PROBE_TIMEOUT_DIRECT_MS = 2200;
const BRIDGE_WATCHDOG_INTERVAL_MS = 5000;
const DIRECT_POLL_INTERVAL_MS = 2000;

function safeStorageGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value == null || value === '') {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, String(value));
    }
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

function normalizeHttpUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `http://${trimmed}`;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    // Strip trailing slashes from pathname
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

function extractHost(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname;
    } catch {
      return trimmed;
    }
  }
  return trimmed.replace(/\/.*$/, '').replace(/:\d+$/, '');
}

function normalizePath(path) {
  if (!path || typeof path !== 'string') return '/';
  return path.startsWith('/') ? path : `/${path}`;
}

function isBlockedMixedContent(url) {
  if (!url || typeof url !== 'string') return false;
  return isPageHttps() && /^http:\/\//i.test(url) && !isLoopbackUrl(url);
}

function toWsUrl(httpBase, wsPath) {
  if (!httpBase || isBlockedMixedContent(httpBase)) return null;
  const wsBase = httpBase.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
  return `${wsBase}${normalizePath(wsPath)}`;
}

function buildDirectStreamBase(directBase, streamPort = DEVICE_CONFIG.STREAM_PORT) {
  if (!directBase) return null;
  try {
    const u = new URL(directBase);
    if (u.protocol === 'http:') {
      u.port = String(streamPort || DEVICE_CONFIG.STREAM_PORT);
      return u.origin;
    }
    // HTTPS reverse proxies typically multiplex stream paths on the same origin
    return directBase;
  } catch {
    return directBase;
  }
}

function isPageHttps() {
  try {
    return typeof window !== 'undefined' && window.location?.protocol === 'https:';
  } catch {
    return false;
  }
}

function isLoopbackUrl(url) {
  try {
    const { hostname } = new URL(url);
    return (
      hostname === '127.0.0.1' ||
      hostname === 'localhost' ||
      hostname === '[::1]' ||
      hostname.endsWith('.localhost')
    );
  } catch {
    return false;
  }
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && Object.prototype.toString.call(val) === '[object Object]';
}

function createCombinedSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timer = null;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason || new DOMException('Aborted', 'AbortError'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'));
    }, timeoutMs);
  }

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  return { signal: controller.signal, cleanup };
}

export class EspTransport extends EventTarget {
  constructor(options = {}) {
    super();

    this._options = options;
    this._running = false;
    this._probing = false;
    this._probeRunId = 0;

    this._ws = null;
    this._wsUrl = null;
    this._reconnectTimer = null;
    this._watchdogTimer = null;
    this._directPollTimer = null;
    this._directFailCount = 0;
    this._preferCustomBridge = false;

    // Read query string overrides (?bridge=... & ?esp=...)
    const params = this._readUrlParams();
    this._queryBridgeUrl = normalizeHttpUrl(params.bridge);
    this._queryEspUrl = normalizeHttpUrl(params.esp);

    // Read saved localStorage URLs
    this._savedBridgeUrl = normalizeHttpUrl(
      options.bridgeUrl || safeStorageGet(STORAGE_KEYS.BRIDGE_URL)
    );
    this._savedDirectUrl = normalizeHttpUrl(
      options.directUrl ||
        safeStorageGet(STORAGE_KEYS.DIRECT_URL) ||
        safeStorageGet(STORAGE_KEYS.MANUAL_IP)
    );

    if (options.bridgeUrl && normalizeHttpUrl(options.bridgeUrl) !== DEVICE_CONFIG.DEFAULT_BRIDGE_URL) {
      this._preferCustomBridge = true;
    }

    this._activeBridgeUrl = null;
    this._activeDirectUrl = null;
    this._directStreamPort = DEVICE_CONFIG.STREAM_PORT;

    this._state = {
      mode: 'disconnected', // 'bridge' | 'direct' | 'connecting' | 'disconnected'
      status: 'disconnected', // 'connected' | 'bridge-only' | 'connecting' | 'reconnecting' | 'disconnected' | 'mismatch'
      bridgeConnected: false,
      espConnected: false,
      wsConnected: false,
      bridgeUrl:
        this._queryBridgeUrl ||
        this._savedBridgeUrl ||
        DEVICE_CONFIG.DEFAULT_BRIDGE_URL,
      directUrl: this._queryEspUrl || this._savedDirectUrl || null,
      deviceId: DEVICE_CONFIG.DEVICE_ID,
      targetMac: DEVICE_CONFIG.TARGET_MAC,
      espIp: null,
      espMac: null,
      discoveryMethod: null,
      rssi: null,
      firmware: null,
      macIp: null,
      bridgeVersion: null,
      ffmpegAvailable: false,
      recordingsDir: null,
      lastSeenMs: null,
      lastError: null,
      reconnectAttempt: 0,
      mixedContentRisk: false,
      bridgeHealth: null,
      identity: null,
      latestStatus: null,
    };

    this._onWindowOnline = () => {
      if (!this._running) return;
      if (!this._state.espConnected || (this._state.mode === 'bridge' && !this._state.wsConnected)) {
        this._clearReconnectTimer();
        this._probeAndConnect();
      }
    };

    this._onVisibilityChange = () => {
      if (!this._running) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        if (!this._state.espConnected) {
          this._clearReconnectTimer();
          this._probeAndConnect();
        } else if (this._state.mode === 'bridge' && !this._state.wsConnected) {
          this._openEventsWs();
        }
      }
    };
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  start() {
    if (this._running) return this;
    this._running = true;

    if (typeof window !== 'undefined') {
      window.addEventListener('online', this._onWindowOnline);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this._onVisibilityChange);
    }

    this._updateState({
      mode: 'connecting',
      status: 'connecting',
      lastError: null,
      reconnectAttempt: 0,
    });

    this._probeAndConnect();
    return this;
  }

  stop() {
    this._running = false;
    this._probeRunId += 1;
    this._probing = false;

    this._clearReconnectTimer();
    this._clearWatchdogTimer();
    this._clearDirectPollTimer();
    this._closeEventsWs();

    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this._onWindowOnline);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
    }

    this._activeBridgeUrl = null;
    this._activeDirectUrl = null;

    this._updateState({
      mode: 'disconnected',
      status: 'disconnected',
      bridgeConnected: false,
      espConnected: false,
      wsConnected: false,
      reconnectAttempt: 0,
    });
    return this;
  }

  // ---------------------------------------------------------------------------
  // Public State & URL Accessors
  // ---------------------------------------------------------------------------

  isBridgeConnected() {
    return Boolean(this._state.bridgeConnected && this._activeBridgeUrl);
  }

  isEspConnected() {
    return Boolean(this._state.espConnected);
  }

  getState() {
    return { ...this._state };
  }

  getStreamUrl(cacheBust = false) {
    let url = null;
    if (this._state.mode === 'bridge' && this._activeBridgeUrl) {
      url = `${this._activeBridgeUrl}/esp-stream`;
    } else if (this._state.mode === 'direct' && this._activeDirectUrl) {
      const streamBase = buildDirectStreamBase(this._activeDirectUrl, this._directStreamPort);
      url = `${streamBase}/stream`;
    }
    if (!url) return null;
    if (cacheBust) {
      return `${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`;
    }
    return url;
  }

  getSnapshotUrl(opts = {}) {
    const saveSd =
      opts === true ||
      (opts && typeof opts === 'object' && (opts.save === 'sd' || opts.saveSd === true));
    const cacheBust =
      opts && typeof opts === 'object' && opts.cacheBust === false ? false : true;

    let url = null;
    if (this._state.mode === 'bridge' && this._activeBridgeUrl) {
      url = saveSd
        ? `${this._activeBridgeUrl}/esp/api/snapshot?save=sd`
        : `${this._activeBridgeUrl}/esp-jpg`;
    } else if (this._state.mode === 'direct' && this._activeDirectUrl) {
      url = saveSd
        ? `${this._activeDirectUrl}/api/snapshot?save=sd`
        : `${this._activeDirectUrl}/api/snapshot`;
    }
    if (!url) return null;
    if (cacheBust) {
      return `${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`;
    }
    return url;
  }

  getAudioWsUrl() {
    if (this._state.mode === 'bridge' && this._activeBridgeUrl) {
      return toWsUrl(this._activeBridgeUrl, DEVICE_CONFIG.AUDIO_WS_PATH);
    }
    if (this._state.mode === 'direct' && this._activeDirectUrl) {
      const streamBase = buildDirectStreamBase(this._activeDirectUrl, this._directStreamPort);
      return toWsUrl(streamBase, DEVICE_CONFIG.AUDIO_WS_PATH);
    }
    return null;
  }

  getSdDownloadUrl(sdPath, download = false) {
    const cleanPath = normalizePath(sdPath || '/');
    const qs = `path=${encodeURIComponent(cleanPath)}${download ? '&download=1' : ''}`;
    if (this._state.mode === 'bridge' && this._activeBridgeUrl) {
      return `${this._activeBridgeUrl}/esp/api/sd/download?${qs}`;
    }
    if (this._state.mode === 'direct' && this._activeDirectUrl) {
      return `${this._activeDirectUrl}/api/sd/download?${qs}`;
    }
    return null;
  }

  getLocalFileUrl(localPath, download = false) {
    if (!this._activeBridgeUrl) return null;
    const cleanPath = normalizePath(localPath || '/');
    const qs = `path=${encodeURIComponent(cleanPath)}${download ? '&download=1' : ''}`;
    return `${this._activeBridgeUrl}/local/file?${qs}`;
  }

  // ---------------------------------------------------------------------------
  // Unified HTTP Fetch Methods
  // ---------------------------------------------------------------------------

  async espFetch(path, opts = {}) {
    const normalized = normalizePath(path);
    let url = null;

    if (this._state.mode === 'bridge' && this._activeBridgeUrl) {
      url = `${this._activeBridgeUrl}/esp${normalized}`;
    } else if (this._state.mode === 'direct' && this._activeDirectUrl) {
      url = `${this._activeDirectUrl}${normalized}`;
    } else {
      throw new Error('ESP32-CAM is not connected');
    }

    const headers = new Headers(opts.headers || {});
    if (!headers.has('X-Pair-Token')) {
      headers.set('X-Pair-Token', DEVICE_CONFIG.PAIR_TOKEN);
    }

    return this._performFetch(url, { ...opts, headers }, { target: 'esp' });
  }

  async bridgeFetch(path, opts = {}) {
    const normalized = normalizePath(path);
    const base = this._activeBridgeUrl;
    if (!base) {
      throw new Error('Local Mac Bridge is not connected');
    }

    const url = `${base}${normalized}`;
    const headers = new Headers(opts.headers || {});
    if (normalized.startsWith('/esp/') && !headers.has('X-Pair-Token')) {
      headers.set('X-Pair-Token', DEVICE_CONFIG.PAIR_TOKEN);
    }

    return this._performFetch(url, { ...opts, headers }, { target: 'bridge' });
  }

  async espJson(path, opts = {}) {
    const res = await this.espFetch(path, opts);
    return this._parseJsonResponse(res);
  }

  async bridgeJson(path, opts = {}) {
    const res = await this.bridgeFetch(path, opts);
    return this._parseJsonResponse(res);
  }

  // ---------------------------------------------------------------------------
  // Discovery & Manual Configuration Controls
  // ---------------------------------------------------------------------------

  async triggerDiscover() {
    if (this.isBridgeConnected()) {
      const res = await this.bridgeFetch('/bridge/discover', {
        method: 'POST',
        timeoutMs: 15000,
      });
      const data = await this._parseJsonResponse(res);

      // Refresh bridge health so state reflects discovery outcome immediately
      const health = await this._probeBridge(this._activeBridgeUrl, 2500);
      if (health) {
        this._applyBridgeHealth(this._activeBridgeUrl, health);
      } else if (data && data.esp) {
        this._applyBridgeEspInfo(data.esp);
      }

      this._emitEvent({ type: 'discover', source: 'bridge', data });
      return data;
    }

    // Not on bridge: run immediate auto-pairing probe cycle
    this._clearReconnectTimer();
    await this._probeAndConnect({ force: true });
    const result = {
      ok: this.isEspConnected(),
      mode: this._state.mode,
      bridgeConnected: this.isBridgeConnected(),
      espConnected: this.isEspConnected(),
      state: this.getState(),
    };
    this._emitEvent({ type: 'discover', source: 'transport', data: result });
    return result;
  }

  async setManualIp(ip) {
    const trimmed = typeof ip === 'string' ? ip.trim() : '';

    if (!trimmed) {
      this._savedDirectUrl = null;
      safeStorageSet(STORAGE_KEYS.DIRECT_URL, '');
      safeStorageSet(STORAGE_KEYS.MANUAL_IP, '');
      this._updateState({ directUrl: this._queryEspUrl || null, lastError: null });
      if (this._running && !this.isBridgeConnected()) {
        this._clearReconnectTimer();
        await this._probeAndConnect({ force: true });
      }
      return { ok: true, cleared: true, state: this.getState() };
    }

    const host = extractHost(trimmed);
    const normalizedDirectUrl = normalizeHttpUrl(trimmed);

    // If Local Mac Bridge is active, ask the bridge to pin & verify this ESP IP
    if (this.isBridgeConnected()) {
      const res = await this.bridgeFetch('/bridge/set-ip', {
        method: 'POST',
        json: { ip: host || trimmed },
        timeoutMs: 8000,
      });
      const data = await this._parseJsonResponse(res);

      const health = await this._probeBridge(this._activeBridgeUrl, 2500);
      if (health) {
        this._applyBridgeHealth(this._activeBridgeUrl, health);
      }

      if (normalizedDirectUrl) {
        this._savedDirectUrl = normalizedDirectUrl;
        safeStorageSet(STORAGE_KEYS.DIRECT_URL, normalizedDirectUrl);
        safeStorageSet(STORAGE_KEYS.MANUAL_IP, host || trimmed);
        this._updateState({ directUrl: normalizedDirectUrl });
      }

      this._emitEvent({ type: 'manual_ip', source: 'bridge', ip: host || trimmed, data });
      return data;
    }

    // Otherwise store as direct ESP URL and immediately probe /api/identity
    if (!normalizedDirectUrl) {
      throw new Error(`Invalid IP or URL: "${trimmed}"`);
    }

    this._savedDirectUrl = normalizedDirectUrl;
    safeStorageSet(STORAGE_KEYS.DIRECT_URL, normalizedDirectUrl);
    safeStorageSet(STORAGE_KEYS.MANUAL_IP, host || trimmed);
    this._updateState({ directUrl: normalizedDirectUrl, lastError: null });

    const probe = await this._probeDirect(normalizedDirectUrl, 4000);
    if (probe.ok) {
      this._enterDirectMode(normalizedDirectUrl, probe.identity);
      this._emitEvent({ type: 'manual_ip', source: 'direct', ip: host || trimmed, identity: probe.identity });
      return { ok: true, identity: probe.identity, state: this.getState() };
    }

    this._updateState({
      status: probe.mismatch ? 'mismatch' : this._state.status,
      lastError: probe.error || 'Could not reach ESP32-CAM at that address',
      mixedContentRisk: Boolean(probe.mixedContentRisk),
    });
    return {
      ok: false,
      mismatch: Boolean(probe.mismatch),
      error: probe.error,
      state: this.getState(),
    };
  }

  async setBridgeUrl(url) {
    const trimmed = typeof url === 'string' ? url.trim() : '';

    if (!trimmed) {
      this._savedBridgeUrl = null;
      this._preferCustomBridge = false;
      safeStorageSet(STORAGE_KEYS.BRIDGE_URL, '');
      this._updateState({
        bridgeUrl: this._queryBridgeUrl || DEVICE_CONFIG.DEFAULT_BRIDGE_URL,
        lastError: null,
      });
    } else {
      const normalized = normalizeHttpUrl(trimmed);
      if (!normalized) {
        throw new Error(`Invalid bridge URL: "${trimmed}"`);
      }
      this._savedBridgeUrl = normalized;
      this._preferCustomBridge = normalized !== DEVICE_CONFIG.DEFAULT_BRIDGE_URL;
      safeStorageSet(STORAGE_KEYS.BRIDGE_URL, normalized);
      this._updateState({ bridgeUrl: normalized, lastError: null });
    }

    // Drop existing transport cleanly and re-probe with new bridge URL
    this._closeEventsWs();
    this._clearWatchdogTimer();
    this._clearDirectPollTimer();
    this._clearReconnectTimer();
    this._activeBridgeUrl = null;

    if (this._running) {
      await this._probeAndConnect({ force: true });
    }
    return this.getState();
  }

  // ---------------------------------------------------------------------------
  // Internal Auto-Pairing Engine
  // ---------------------------------------------------------------------------

  _readUrlParams() {
    try {
      if (typeof window === 'undefined' || !window.location?.search) {
        return { bridge: null, esp: null };
      }
      const sp = new URLSearchParams(window.location.search);
      return {
        bridge: sp.get('bridge'),
        esp: sp.get('esp'),
      };
    } catch {
      return { bridge: null, esp: null };
    }
  }

  async _probeAndConnect({ force = false } = {}) {
    if (!this._running && !force) return;
    if (this._probing && !force) return;

    const runId = ++this._probeRunId;
    this._probing = true;

    try {
      const wasConnected = this._state.espConnected || this._state.bridgeConnected;
      if (!wasConnected) {
        this._updateState({
          mode: 'connecting',
          status: this._state.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
        });
      }

      // -----------------------------------------------------------------------
      // PRIORITY 1: Local Mac Bridge (http://127.0.0.1:8787)
      // (If user explicitly called setBridgeUrl(custom), try custom first then default)
      // -----------------------------------------------------------------------
      const bridgeCandidates = [];
      const addBridgeCandidate = (u) => {
        if (u && !bridgeCandidates.includes(u)) bridgeCandidates.push(u);
      };

      if (this._preferCustomBridge && this._savedBridgeUrl) {
        addBridgeCandidate(this._savedBridgeUrl);
        addBridgeCandidate(DEVICE_CONFIG.DEFAULT_BRIDGE_URL);
        addBridgeCandidate(this._queryBridgeUrl);
      } else {
        // If this Studio is served DIRECTLY from the ESP32-CAM itself (http://<esp-ip>/ or .local),
        // immediately pair with same-origin ESP32 without waiting for Mac Bridge!
        if (
          typeof window !== 'undefined' &&
          window.location?.protocol === 'http:' &&
          !isLoopbackUrl(window.location.origin)
        ) {
          const selfProbe = await this._probeDirect(window.location.origin, 2200);
          if (runId !== this._probeRunId) return;
          if (selfProbe.ok) {
            this._enterDirectMode(window.location.origin, selfProbe.identity);
            return;
          }
        }
        // Strict Priority 1: Local Mac Bridge
        addBridgeCandidate(DEVICE_CONFIG.DEFAULT_BRIDGE_URL);
        // Priority 2 (bridge): ?bridge=... or saved localStorage bridge URL
        addBridgeCandidate(this._queryBridgeUrl);
        addBridgeCandidate(this._savedBridgeUrl);
      }

      for (const candidate of bridgeCandidates) {
        if (runId !== this._probeRunId) return;
        const health = await this._probeBridge(candidate, PROBE_TIMEOUT_BRIDGE_MS);
        if (runId !== this._probeRunId) return;
        if (health) {
          this._enterBridgeMode(candidate, health);
          return;
        }
      }

      // -----------------------------------------------------------------------
      // PRIORITY 1.5: Auto-discovered Public Cloudflare Tunnel via Rendezvous Gist
      // Allows opening GitHub Pages from ANY phone/laptop even without local Mac Bridge!
      // -----------------------------------------------------------------------
      try {
        const gistRes = await fetch(
          'https://api.github.com/gists/8df27e7b80d28db234fd9dbb0ad0c1f6',
          { cache: 'no-store' }
        );
        if (gistRes.ok) {
          const gistData = await gistRes.json();
          const rawContent = gistData?.files?.['esp32cam_rendezvous.json']?.content;
          if (rawContent) {
            const parsed = JSON.parse(rawContent);
            const tunnelUrl = normalizeHttpUrl(parsed?.tunnel);
            if (tunnelUrl && !bridgeCandidates.includes(tunnelUrl)) {
              const health = await this._probeBridge(tunnelUrl, 3500);
              if (runId !== this._probeRunId) return;
              if (health) {
                this._enterBridgeMode(tunnelUrl, health);
                return;
              }
            }
          }
        }
      } catch {
        // Ignore rendezvous lookup errors and continue to direct LAN probes
      }

      // -----------------------------------------------------------------------
      // PRIORITY 2: URL query ?esp=... or saved localStorage custom direct URL
      // -----------------------------------------------------------------------
      const directPriority2 = [];
      const addDirect2 = (u) => {
        if (u && !directPriority2.includes(u)) directPriority2.push(u);
      };
      addDirect2(this._queryEspUrl);
      addDirect2(this._savedDirectUrl);

      let lastDirectError = null;
      let mismatchDetected = false;
      let mixedContentRisk = false;

      for (const candidate of directPriority2) {
        if (runId !== this._probeRunId) return;
        const probe = await this._probeDirect(candidate, PROBE_TIMEOUT_DIRECT_MS);
        if (runId !== this._probeRunId) return;
        if (probe.ok) {
          this._enterDirectMode(candidate, probe.identity);
          return;
        }
        if (probe.mismatch) mismatchDetected = true;
        if (probe.mixedContentRisk) mixedContentRisk = true;
        if (probe.error) lastDirectError = probe.error;
      }

      // -----------------------------------------------------------------------
      // PRIORITY 3: Direct LAN mode (same-origin / mDNS / Rescue AP)
      // -----------------------------------------------------------------------
      const lanCandidates = this._getDirectLanCandidates(directPriority2);
      if (lanCandidates.length > 0) {
        const probes = await Promise.all(
          lanCandidates.map(async (candidate) => ({
            candidate,
            result: await this._probeDirect(candidate, PROBE_TIMEOUT_DIRECT_MS),
          }))
        );
        if (runId !== this._probeRunId) return;

        const matched = probes.find((p) => p.result.ok);
        if (matched) {
          this._enterDirectMode(matched.candidate, matched.result.identity);
          return;
        }

        for (const p of probes) {
          if (p.result.mismatch) mismatchDetected = true;
          if (p.result.mixedContentRisk) mixedContentRisk = true;
          if (p.result.error && !lastDirectError) lastDirectError = p.result.error;
        }
      }

      // Nothing matched — transition cleanly to reconnecting state and schedule backoff
      this._activeBridgeUrl = null;
      this._activeDirectUrl = null;
      this._closeEventsWs();
      this._clearWatchdogTimer();
      this._clearDirectPollTimer();

      const nextAttempt = this._state.reconnectAttempt + 1;
      const defaultMsg = isPageHttps()
        ? `Start the Local Mac Bridge (${DEVICE_CONFIG.DEFAULT_BRIDGE_URL}) to auto-pair with ${DEVICE_CONFIG.DEVICE_ID}.`
        : `Searching for ${DEVICE_CONFIG.DEVICE_ID} (${DEVICE_CONFIG.TARGET_MAC})...`;

      this._updateState({
        mode: 'disconnected',
        status: mismatchDetected ? 'mismatch' : 'reconnecting',
        bridgeConnected: false,
        espConnected: false,
        wsConnected: false,
        reconnectAttempt: nextAttempt,
        mixedContentRisk: mixedContentRisk || isPageHttps(),
        lastError: lastDirectError || defaultMsg,
      });

      this._scheduleReconnect();
    } finally {
      if (runId === this._probeRunId) {
        this._probing = false;
      }
    }
  }

  _getDirectLanCandidates(alreadyTried = []) {
    const candidates = [];
    const add = (u) => {
      const norm = normalizeHttpUrl(u);
      if (norm && !alreadyTried.includes(norm) && !candidates.includes(norm)) {
        candidates.push(norm);
      }
    };

    try {
      if (typeof window !== 'undefined' && window.location) {
        const { protocol, hostname, origin } = window.location;
        const isPublicHost =
          hostname.endsWith('.github.io') ||
          hostname === 'localhost' ||
          hostname === '127.0.0.1' ||
          hostname === '';

        // If served directly from the ESP32 itself (e.g. Rescue UI or LAN IP)
        if ((protocol === 'http:' || protocol === 'https:') && !isPublicHost) {
          add(origin);
        }

        // Only probe raw http:// LAN targets when page is not HTTPS (avoids Mixed Content errors)
        if (protocol === 'http:' || protocol === 'file:') {
          add(`http://${DEVICE_CONFIG.MDNS_HOST}`);
          add(`http://${DEVICE_CONFIG.RESCUE_AP_IP}`);
        }
      }
    } catch {
      // Ignore non-browser environments
    }

    return candidates;
  }

  async _probeBridge(bridgeUrl, timeoutMs = PROBE_TIMEOUT_BRIDGE_MS) {
    if (isBlockedMixedContent(bridgeUrl)) {
      return null;
    }
    const { signal, cleanup } = createCombinedSignal(timeoutMs);
    try {
      const res = await fetch(`${bridgeUrl}/bridge/health`, {
        method: 'GET',
        cache: 'no-store',
        signal,
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (!data || data.ok !== true) return null;
      return data;
    } catch {
      return null;
    } finally {
      cleanup();
    }
  }

  async _probeDirect(espBaseUrl, timeoutMs = PROBE_TIMEOUT_DIRECT_MS) {
    const httpsMixedContent = isBlockedMixedContent(espBaseUrl);
    if (httpsMixedContent) {
      return {
        ok: false,
        mixedContentRisk: true,
        error: `Direct HTTP (${espBaseUrl}) is blocked by HTTPS Mixed Content. Use the Local Mac Bridge (${DEVICE_CONFIG.DEFAULT_BRIDGE_URL}).`,
      };
    }

    const { signal, cleanup } = createCombinedSignal(timeoutMs);
    try {
      const res = await fetch(`${espBaseUrl}/api/identity`, {
        method: 'GET',
        cache: 'no-store',
        headers: { 'X-Pair-Token': DEVICE_CONFIG.PAIR_TOKEN },
        signal,
      });
      if (!res.ok) {
        return { ok: false, error: `HTTP ${res.status} from ${espBaseUrl}` };
      }

      const identity = await res.json();
      if (!matchesDeviceIdentity(identity, { requireMac: true })) {
        const foundId = identity?.device_id || 'unknown';
        const foundMac = identity?.mac || 'unknown';
        return {
          ok: false,
          mismatch: true,
          error: `Rejected non-target device (${foundId} / ${foundMac}); expected ${DEVICE_CONFIG.DEVICE_ID} (${DEVICE_CONFIG.TARGET_MAC}).`,
        };
      }

      return { ok: true, identity };
    } catch (err) {
      return {
        ok: false,
        mixedContentRisk: httpsMixedContent,
        error: httpsMixedContent
          ? `Direct HTTP (${espBaseUrl}) is blocked by HTTPS Mixed Content. Use the Local Mac Bridge (${DEVICE_CONFIG.DEFAULT_BRIDGE_URL}).`
          : err?.message || `Failed to reach ${espBaseUrl}`,
      };
    } finally {
      cleanup();
    }
  }

  // ---------------------------------------------------------------------------
  // Bridge Mode Management & /ws/events
  // ---------------------------------------------------------------------------

  _enterBridgeMode(bridgeUrl, health) {
    this._clearReconnectTimer();
    this._clearDirectPollTimer();

    const bridgeChanged = this._activeBridgeUrl !== bridgeUrl;
    this._activeBridgeUrl = bridgeUrl;
    this._activeDirectUrl = null;
    this._directFailCount = 0;

    this._applyBridgeHealth(bridgeUrl, health);

    if (bridgeChanged || !this._ws || this._ws.readyState > WebSocket.OPEN) {
      this._openEventsWs();
    }

    this._startBridgeWatchdog();
  }

  _applyBridgeHealth(bridgeUrl, health) {
    const esp = health?.esp || null;
    const espState = this._evaluateBridgeEsp(esp);

    this._updateState({
      mode: 'bridge',
      bridgeConnected: true,
      bridgeUrl,
      bridgeVersion: health?.bridge_version || null,
      macIp: health?.mac_ip || null,
      ffmpegAvailable: Boolean(health?.ffmpeg),
      recordingsDir: health?.recordings_dir || null,
      bridgeHealth: health,
      reconnectAttempt: 0,
      mixedContentRisk: false,
      ...espState,
    });
  }

  _applyBridgeEspInfo(esp) {
    const espState = this._evaluateBridgeEsp(esp);
    this._updateState(espState);
  }

  _evaluateBridgeEsp(esp) {
    if (!esp || !esp.connected) {
      return {
        espConnected: false,
        status: 'bridge-only',
        espIp: esp?.ip || null,
        espMac: esp?.mac ? normalizeMac(esp.mac) : null,
        discoveryMethod: esp?.method || null,
        rssi: typeof esp?.rssi === 'number' ? esp.rssi : null,
        lastSeenMs: typeof esp?.last_seen_ms === 'number' ? esp.last_seen_ms : null,
        lastError: null,
      };
    }

    // Strict exclusive identity verification even through the local bridge
    const valid = matchesDeviceIdentity(esp, { requireMac: false });
    if (!valid) {
      return {
        espConnected: false,
        status: 'mismatch',
        espIp: esp.ip || null,
        espMac: esp.mac ? normalizeMac(esp.mac) : null,
        discoveryMethod: esp.method || null,
        rssi: typeof esp.rssi === 'number' ? esp.rssi : null,
        lastSeenMs: typeof esp.last_seen_ms === 'number' ? esp.last_seen_ms : null,
        lastError: `Bridge reported wrong device (${esp.device_id || 'unknown'} / ${esp.mac || 'unknown'}); expected ${DEVICE_CONFIG.DEVICE_ID}.`,
      };
    }

    return {
      espConnected: true,
      status: 'connected',
      espIp: esp.ip || null,
      espMac: normalizeMac(esp.mac) || DEVICE_CONFIG.TARGET_MAC,
      discoveryMethod: esp.method || null,
      rssi: typeof esp.rssi === 'number' ? esp.rssi : null,
      lastSeenMs: typeof esp.last_seen_ms === 'number' ? esp.last_seen_ms : Date.now(),
      lastError: null,
    };
  }

  _openEventsWs() {
    if (!this._running || !this._activeBridgeUrl) return;
    const wsUrl = toWsUrl(this._activeBridgeUrl, DEVICE_CONFIG.EVENTS_WS_PATH);
    if (!wsUrl) return;

    if (
      this._ws &&
      this._wsUrl === wsUrl &&
      (this._ws.readyState === WebSocket.OPEN || this._ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    this._closeEventsWs();
    this._wsUrl = wsUrl;

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      this._updateState({ wsConnected: false, lastError: err?.message || 'WebSocket failed' });
      return;
    }

    this._ws = ws;

    ws.addEventListener('open', () => {
      if (this._ws !== ws) return;
      this._updateState({ wsConnected: true, reconnectAttempt: 0 });
      this._emitEvent({ type: 'ws_open', url: wsUrl });
    });

    ws.addEventListener('message', (ev) => {
      if (this._ws !== ws) return;
      let payload;
      try {
        payload = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
      } catch {
        payload = { type: 'raw', data: ev.data };
      }

      this._handleBridgeWsMessage(payload);
    });

    ws.addEventListener('error', () => {
      if (this._ws !== ws) return;
      this._emitEvent({ type: 'ws_error', url: wsUrl });
    });

    ws.addEventListener('close', (ev) => {
      if (this._ws !== ws) return;
      this._ws = null;
      this._wsUrl = null;
      this._updateState({ wsConnected: false });
      this._emitEvent({ type: 'ws_close', code: ev.code, reason: ev.reason || '' });

      if (this._running && this._state.mode === 'bridge') {
        this._verifyBridgeOrReconnect();
      }
    });
  }

  _handleBridgeWsMessage(payload) {
    if (!payload || typeof payload !== 'object') return;

    // Extract bridge health / esp discovery metadata if present in event envelope
    const bridgeEsp =
      payload.esp ||
      payload.health?.esp ||
      payload.data?.esp ||
      (payload.type === 'health' ? payload.data?.esp : null);

    if (bridgeEsp && typeof bridgeEsp === 'object') {
      this._applyBridgeEspInfo(bridgeEsp);
    }

    // Extract ESP /api/status telemetry snapshot if present
    const statusObj =
      payload.telemetry ||
      payload.esp_status ||
      payload.status ||
      (payload.type === 'status' && payload.data && typeof payload.data === 'object'
        ? payload.data
        : null);

    if (statusObj && typeof statusObj === 'object' && statusObj.device_id === DEVICE_CONFIG.DEVICE_ID) {
      const updates = {
        latestStatus: statusObj,
        lastSeenMs: Date.now(),
      };
      if (typeof statusObj.wifi?.rssi === 'number') {
        updates.rssi = statusObj.wifi.rssi;
      }
      if (statusObj.wifi?.ip) {
        updates.espIp = statusObj.wifi.ip;
      }
      if (statusObj.mac) {
        updates.espMac = normalizeMac(statusObj.mac);
      }
      this._updateState(updates);
    }

    this._emitEvent(payload);
  }

  _closeEventsWs() {
    const ws = this._ws;
    this._ws = null;
    this._wsUrl = null;
    if (ws) {
      try {
        ws.close(1000, 'transport_reset');
      } catch {
        // Ignore close errors
      }
    }
  }

  _startBridgeWatchdog() {
    this._clearWatchdogTimer();
    this._watchdogTimer = setInterval(async () => {
      if (!this._running || this._state.mode !== 'bridge' || !this._activeBridgeUrl) return;

      const health = await this._probeBridge(this._activeBridgeUrl, PROBE_TIMEOUT_BRIDGE_MS);
      if (!this._running || this._state.mode !== 'bridge') return;

      if (!health) {
        this._handleBridgeDropped('Local Mac Bridge health check failed');
        return;
      }

      this._applyBridgeHealth(this._activeBridgeUrl, health);

      if (!this._ws || this._ws.readyState === WebSocket.CLOSED) {
        this._openEventsWs();
      }
    }, BRIDGE_WATCHDOG_INTERVAL_MS);
  }

  async _verifyBridgeOrReconnect() {
    if (!this._running || !this._activeBridgeUrl) return;
    const health = await this._probeBridge(this._activeBridgeUrl, PROBE_TIMEOUT_BRIDGE_MS);
    if (!this._running) return;
    if (health) {
      this._applyBridgeHealth(this._activeBridgeUrl, health);
      // Bridge is still up; reopen WS after a short pause
      setTimeout(() => {
        if (this._running && this._state.mode === 'bridge' && !this._state.wsConnected) {
          this._openEventsWs();
        }
      }, 1000);
    } else {
      this._handleBridgeDropped('Lost connection to Local Mac Bridge');
    }
  }

  _handleBridgeDropped(reason) {
    this._closeEventsWs();
    this._clearWatchdogTimer();
    this._activeBridgeUrl = null;

    this._updateState({
      mode: 'disconnected',
      status: 'reconnecting',
      bridgeConnected: false,
      espConnected: false,
      wsConnected: false,
      lastError: reason || 'Bridge disconnected',
    });

    this._emitEvent({ type: 'disconnected', source: 'bridge', reason });
    this._scheduleReconnect();
  }

  // ---------------------------------------------------------------------------
  // Direct Mode Management & Polling
  // ---------------------------------------------------------------------------

  _enterDirectMode(directUrl, identity) {
    this._clearReconnectTimer();
    this._clearWatchdogTimer();
    this._closeEventsWs();

    this._activeBridgeUrl = null;
    this._activeDirectUrl = directUrl;
    this._directStreamPort = Number(identity?.stream_port) || DEVICE_CONFIG.STREAM_PORT;
    this._directFailCount = 0;

    this._updateState({
      mode: 'direct',
      status: 'connected',
      bridgeConnected: false,
      espConnected: true,
      wsConnected: false,
      directUrl,
      espIp: identity?.ip || extractHost(directUrl) || null,
      espMac: normalizeMac(identity?.mac) || DEVICE_CONFIG.TARGET_MAC,
      firmware: identity?.firmware || null,
      rssi: typeof identity?.rssi === 'number' ? identity.rssi : null,
      discoveryMethod: 'direct',
      identity,
      lastSeenMs: Date.now(),
      lastError: null,
      reconnectAttempt: 0,
      mixedContentRisk: false,
    });

    this._emitEvent({ type: 'connected', source: 'direct', identity });
    this._startDirectPoll();
  }

  _startDirectPoll() {
    this._clearDirectPollTimer();

    const pollOnce = async () => {
      if (!this._running || this._state.mode !== 'direct' || !this._activeDirectUrl) return;
      try {
        const res = await this.espFetch('/api/status', { timeoutMs: 3500 });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();

        if (!this._running || this._state.mode !== 'direct') return;

        if (data?.device_id && data.device_id !== DEVICE_CONFIG.DEVICE_ID) {
          throw new Error(`Device mismatch during poll: ${data.device_id}`);
        }

        this._directFailCount = 0;
        this._updateState({
          espConnected: true,
          status: 'connected',
          latestStatus: data,
          espIp: data?.wifi?.ip || this._state.espIp,
          rssi: typeof data?.wifi?.rssi === 'number' ? data.wifi.rssi : this._state.rssi,
          lastSeenMs: Date.now(),
          lastError: null,
        });
        this._emitEvent({ type: 'status', source: 'direct', data });
      } catch (err) {
        if (!this._running || this._state.mode !== 'direct') return;
        this._directFailCount += 1;
        if (this._directFailCount >= 2) {
          this._clearDirectPollTimer();
          this._activeDirectUrl = null;
          this._updateState({
            mode: 'disconnected',
            status: 'reconnecting',
            espConnected: false,
            lastError: err?.message || 'Direct ESP32-CAM connection lost',
          });
          this._emitEvent({ type: 'disconnected', source: 'direct', reason: err?.message });
          this._scheduleReconnect();
        }
      }
    };

    pollOnce();
    this._directPollTimer = setInterval(pollOnce, DIRECT_POLL_INTERVAL_MS);
  }

  // ---------------------------------------------------------------------------
  // Backoff Timers & Fetch Execution Helpers
  // ---------------------------------------------------------------------------

  _scheduleReconnect() {
    if (!this._running) return;
    this._clearReconnectTimer();

    const idx = Math.min(
      Math.max(this._state.reconnectAttempt - 1, 0),
      RECONNECT_SCHEDULE_MS.length - 1
    );
    const baseDelay = RECONNECT_SCHEDULE_MS[idx];
    const jitter = Math.round(baseDelay * (Math.random() * 0.2));
    const delayMs = baseDelay + jitter;

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._running) {
        this._probeAndConnect();
      }
    }, delayMs);
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer !== null) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _clearWatchdogTimer() {
    if (this._watchdogTimer !== null) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = null;
    }
  }

  _clearDirectPollTimer() {
    if (this._directPollTimer !== null) {
      clearInterval(this._directPollTimer);
      this._directPollTimer = null;
    }
  }

  async _performFetch(url, opts = {}, { target } = {}) {
    const {
      timeoutMs,
      timeout,
      json,
      signal: externalSignal,
      headers: rawHeaders,
      body: rawBody,
      ...rest
    } = opts;

    const headers = new Headers(rawHeaders || {});
    let body = rawBody;

    if (json !== undefined) {
      body = JSON.stringify(json);
      if (!headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
    } else if (isPlainObject(rawBody)) {
      body = JSON.stringify(rawBody);
      if (!headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
    }

    const effectiveTimeout = timeoutMs ?? timeout ?? DEFAULT_FETCH_TIMEOUT_MS;
    const { signal, cleanup } = createCombinedSignal(effectiveTimeout, externalSignal);

    try {
      const response = await fetch(url, {
        cache: 'no-store',
        ...rest,
        headers,
        body,
        signal,
      });
      return response;
    } catch (err) {
      // Trigger non-blocking health verification if bridge fetch failed due to network error
      if (target === 'bridge' && this._running && this._state.mode === 'bridge' && err?.name !== 'AbortError') {
        this._verifyBridgeOrReconnect();
      }
      throw err;
    } finally {
      cleanup();
    }
  }

  async _parseJsonResponse(res) {
    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }
    if (!res.ok) {
      const msg = parsed?.error || parsed?.message || `HTTP ${res.status} ${res.statusText}`;
      const error = new Error(msg);
      error.status = res.status;
      error.data = parsed;
      throw error;
    }
    return parsed;
  }

  // ---------------------------------------------------------------------------
  // State Mutation & Event Dispatch
  // ---------------------------------------------------------------------------

  _updateState(patch) {
    if (!patch || typeof patch !== 'object') return;
    let changed = false;
    for (const key of Object.keys(patch)) {
      if (this._state[key] !== patch[key]) {
        this._state[key] = patch[key];
        changed = true;
      }
    }
    if (changed) {
      const snapshot = this.getState();
      this.dispatchEvent(new CustomEvent('state', { detail: snapshot }));
    }
  }

  _emitEvent(detail) {
    this.dispatchEvent(new CustomEvent('event', { detail }));
  }
}

export default EspTransport;

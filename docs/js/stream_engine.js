/**
 * ESP32-CAM Studio — High-Performance MJPEG Stream Engine
 *
 * Streams multipart MJPEG over `fetch()` + `ReadableStream` using an O(N)
 * binary JPEG SOI/EOI (`0xFFD8`..`0xFFD9`) scanner, decodes frames with
 * `createImageBitmap` onto `#streamCanvas` (zero-copy access for local
 * MediaRecorder / canvas capture), falls back cleanly to `<img>` when needed,
 * measures exact real-time FPS / KB/s bitrate / latency, and auto-recovers
 * from stalls or freezes in 2.5 seconds.
 */

const DEFAULT_STALL_TIMEOUT_MS = 2000;
const INITIAL_CONNECT_TIMEOUT_MS = 3500;
const WATCHDOG_INTERVAL_MS = 200;
const HUD_UPDATE_INTERVAL_MS = 250;
const METRICS_WINDOW_MS = 2000;
const INITIAL_BUFFER_BYTES = 131072; // 128 KB
const MAX_BUFFER_BYTES = 2 * 1024 * 1024; // 2 MB safety cap
const MAX_FETCH_FAILS_BEFORE_IMG_FALLBACK = 2;
const HIDDEN_PAUSE_GRACE_MS = 12000; // Pause hidden background tab after 12s grace

export class StreamEngine {
  /**
   * Supports:
   *  - new StreamEngine(api, options)
   *  - new StreamEngine(options)
   *  - new StreamEngine()
   */
  constructor(apiOrOptions = null, maybeOptions = {}) {
    let api = null;
    let opts = {};

    if (apiOrOptions && typeof apiOrOptions === 'object') {
      const looksLikeApi =
        typeof apiOrOptions.getStreamUrl === 'function' ||
        typeof apiOrOptions.espStreamUrl === 'function' ||
        typeof apiOrOptions.getEspStreamUrl === 'function' ||
        typeof apiOrOptions.espJson === 'function' ||
        typeof apiOrOptions.espFetch === 'function' ||
        typeof apiOrOptions.espGet === 'function' ||
        typeof apiOrOptions.request === 'function';

      if (looksLikeApi) {
        api = apiOrOptions;
        opts = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
      } else {
        opts = apiOrOptions;
        api = opts.api || null;
      }
    }

    this.api = api;
    this.opts = opts;

    this.stallTimeoutMs =
      Number(opts.stallTimeoutMs) > 0 ? Number(opts.stallTimeoutMs) : DEFAULT_STALL_TIMEOUT_MS;
    this.connectTimeoutMs =
      Number(opts.connectTimeoutMs) > 0
        ? Number(opts.connectTimeoutMs)
        : Math.max(this.stallTimeoutMs * 2, INITIAL_CONNECT_TIMEOUT_MS);

    this._streamUrl = typeof opts.streamUrl === 'string' ? opts.streamUrl : '';
    this._getStreamUrlFn = typeof opts.getStreamUrl === 'function' ? opts.getStreamUrl : null;

    // Callbacks & listeners
    this._onFrame = typeof opts.onFrame === 'function' ? opts.onFrame : null;
    this._onStats = typeof opts.onStats === 'function' ? opts.onStats : null;
    this._onStateChange = typeof opts.onStateChange === 'function' ? opts.onStateChange : null;
    this._onError = typeof opts.onError === 'function' ? opts.onError : null;
    this._frameListeners = new Set();

    // Runtime state
    this._running = false;
    this._connected = false;
    this._stalled = false;
    this._mode = 'idle'; // 'idle' | 'fetch' | 'img'
    this._sessionId = 0;
    this._abortController = null;
    this._reconnectTimer = null;
    this._watchdogTimer = null;
    this._hudTimer = null;
    this._hiddenPauseTimer = null;
    this._pausedByVisibility = false;
    this._captureTracks = new Set();
    this._reconnectAttempts = 0;
    this._consecutiveFetchFails = 0;
    this._preferImgFallback = false;

    // Decode pipeline (latest-frame-wins, zero queue lag)
    this._decoding = false;
    this._pendingFrame = null;
    this._lastJpegBytes = null;
    this._ctx = null;
    this._fallbackImg = null;
    this._createdFallbackImg = false;
    this._imgRafId = null;

    // Timing & telemetry
    this._connectStartedAt = 0;
    this._firstByteAt = 0;
    this._lastFrameAt = 0;
    this._lastByteAt = 0;
    this._frameTimestamps = [];
    this._byteSamples = [];
    this._frameCount = 0;
    this._droppedFrames = 0;
    this._recoveries = 0;
    this._lastFrameBytes = 0;
    this._width = 0;
    this._height = 0;
    this._actualFps = 0;
    this._bitrateKBps = 0;
    this._bytesPerSec = 0;
    this._ttfbMs = 0;
    this._decodeMs = 0;
    this._frameIntervalMs = 0;
    this._latencyMs = 0;
    this._expectedFps = 0;
    this._expectedFpsLabel = '--';

    // DOM cache
    this._dom = {};
    this._unitHints = new WeakMap();
    this._resolveDom();

    // Recover smoothly if tab returns from background sleep
    this._boundVisibilityChange = this._handleVisibilityChange.bind(this);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this._boundVisibilityChange);
    }
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  setStreamUrl(url) {
    if (typeof url === 'string') {
      this._streamUrl = url.trim();
    }
  }

  start(url) {
    if (typeof url === 'string' && url.trim()) {
      this._streamUrl = url.trim();
    }

    const resolvedUrl = this._resolveStreamUrl();
    if (!resolvedUrl) {
      this._setPlaceholderVisible(true);
      this._emitState('waiting', 'No stream URL configured');
      return false;
    }

    // If already running with the same URL and connected, keep it alive
    if (this._running && this._activeUrl === resolvedUrl && this._connected) {
      return true;
    }

    this._stopInternal(false);
    this._running = true;
    this._activeUrl = resolvedUrl;
    this._reconnectAttempts = 0;

    this._startTimers();
    this._connect();
    return true;
  }

  stop() {
    this._stopInternal(true);
  }

  restart(url) {
    if (typeof url === 'string' && url.trim()) {
      this._streamUrl = url.trim();
    }
    this._preferImgFallback = false;
    this._consecutiveFetchFails = 0;
    this._reconnectAttempts = 0;
    this._stopInternal(false);

    const resolvedUrl = this._resolveStreamUrl();
    if (!resolvedUrl) {
      this._setPlaceholderVisible(true);
      this._emitState('idle', 'No stream URL configured');
      return false;
    }

    this._running = true;
    this._activeUrl = resolvedUrl;
    this._startTimers();
    this._connect();
    return true;
  }

  setExpectedFps(fps, label) {
    const numeric = Number(fps);
    this._expectedFps = Number.isFinite(numeric) && numeric > 0 ? numeric : 0;

    if (typeof label === 'string' && label.trim()) {
      this._expectedFpsLabel = label.trim();
    } else if (this._expectedFps > 0) {
      const rounded = Number.isInteger(this._expectedFps)
        ? String(this._expectedFps)
        : this._expectedFps.toFixed(1);
      this._expectedFpsLabel = `~${rounded} FPS`;
    } else {
      this._expectedFpsLabel = '--';
    }

    this._renderExpectedFpsHud();
    this._updateFpsHealthIndicator();
  }

  getCanvas() {
    this._resolveDom();
    return this._dom.canvas || null;
  }

  captureStream(fps) {
    const canvas = this.getCanvas();
    if (!canvas || typeof canvas.captureStream !== 'function') {
      return null;
    }
    const stream = typeof fps === 'number' ? canvas.captureStream(fps) : canvas.captureStream();
    if (stream && typeof stream.getVideoTracks === 'function') {
      for (const track of stream.getVideoTracks()) {
        this._captureTracks.add(track);
        track.addEventListener?.('ended', () => this._captureTracks.delete(track), { once: true });
      }
    }
    return stream;
  }

  _hasLiveCaptureTrack() {
    for (const track of this._captureTracks) {
      if (track.readyState === 'live') return true;
      this._captureTracks.delete(track);
    }
    return false;
  }

  addFrameListener(fn) {
    if (typeof fn === 'function') {
      this._frameListeners.add(fn);
    }
    return () => this._frameListeners.delete(fn);
  }

  removeFrameListener(fn) {
    this._frameListeners.delete(fn);
  }

  /**
   * Returns a Promise<Blob|null> for the most recent frame.
   * Uses the raw unmodified camera JPEG bytes (zero re-encoding) when available
   * and `type === 'image/jpeg'`, falling back to `canvas.toBlob()`.
   */
  async getCurrentFrameBlob(type = 'image/jpeg', quality = 0.92) {
    if (
      this._lastJpegBytes &&
      this._lastJpegBytes.byteLength > 0 &&
      (!type || type === 'image/jpeg')
    ) {
      return new Blob([this._lastJpegBytes], { type: 'image/jpeg' });
    }

    const canvas = this.getCanvas();
    if (canvas && canvas.width > 0 && canvas.height > 0 && typeof canvas.toBlob === 'function') {
      try {
        const blob = await new Promise((resolve) => {
          canvas.toBlob((b) => resolve(b || null), type || 'image/jpeg', quality);
        });
        if (blob) return blob;
      } catch {
        // Canvas may be CORS-tainted in <img> fallback mode; fall through to /jpg
      }
    }

    // Last-resort snapshot fallback if running in <img> fallback mode
    const snapshotUrl = this._resolveSnapshotUrl();
    if (snapshotUrl) {
      try {
        const res = await fetch(this._withCacheBust(snapshotUrl), { cache: 'no-store' });
        if (res.ok) {
          return await res.blob();
        }
      } catch {
        // Ignore snapshot fallback failure
      }
    }

    return null;
  }

  getStats() {
    this._recomputeMetrics(performance.now());
    return {
      running: this._running,
      connected: this._connected,
      stalled: this._stalled,
      mode: this._mode,
      streamUrl: this._activeUrl || this._resolveStreamUrl() || '',
      actualFps: Number(this._actualFps.toFixed(1)),
      expectedFps: this._expectedFps,
      expectedFpsLabel: this._expectedFpsLabel,
      bitrateKBps: Number(this._bitrateKBps.toFixed(1)),
      bytesPerSec: Math.round(this._bytesPerSec),
      width: this._width,
      height: this._height,
      resolution: this._width && this._height ? `${this._width}x${this._height}` : '--',
      latencyMs: Math.round(this._latencyMs),
      decodeMs: Number(this._decodeMs.toFixed(1)),
      ttfbMs: Math.round(this._ttfbMs),
      frameIntervalMs: Math.round(this._frameIntervalMs),
      frameCount: this._frameCount,
      droppedFrames: this._droppedFrames,
      lastFrameBytes: this._lastFrameBytes,
      recoveries: this._recoveries,
      lastFrameAt: this._lastFrameAt,
    };
  }

  destroy() {
    this.stop();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._boundVisibilityChange);
    }
    if (this._createdFallbackImg && this._fallbackImg && this._fallbackImg.parentNode) {
      this._fallbackImg.parentNode.removeChild(this._fallbackImg);
    }
    this._frameListeners.clear();
  }

  // ---------------------------------------------------------------------------
  // Internal Connection & Lifecycle
  // ---------------------------------------------------------------------------

  _stopInternal(showPlaceholder) {
    this._running = false;
    this._connected = false;
    this._stalled = false;
    this._pausedByVisibility = false;
    this._mode = 'idle';
    this._sessionId += 1;

    this._clearTimers();
    this._abortFetch();
    this._teardownImgFallback();
    this._pendingFrame = null;
    this._decoding = false;

    this._resetLiveMetrics();
    this._updateHud();

    if (showPlaceholder) {
      this._setPlaceholderVisible(true);
      this._emitState('stopped', 'Stream stopped');
    }
  }

  _startTimers() {
    this._clearTimers();
    this._watchdogTimer = setInterval(() => this._watchdogTick(), WATCHDOG_INTERVAL_MS);
    this._hudTimer = setInterval(() => {
      this._recomputeMetrics(performance.now());
      this._updateHud();
      if (this._onStats) {
        try {
          this._onStats(this.getStats());
        } catch {
          // Ignore subscriber errors
        }
      }
    }, HUD_UPDATE_INTERVAL_MS);
  }

  _clearTimers() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._watchdogTimer) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = null;
    }
    if (this._hudTimer) {
      clearInterval(this._hudTimer);
      this._hudTimer = null;
    }
    if (this._hiddenPauseTimer) {
      clearTimeout(this._hiddenPauseTimer);
      this._hiddenPauseTimer = null;
    }
  }

  _abortFetch() {
    if (this._abortController) {
      try {
        this._abortController.abort();
      } catch {
        // Ignore abort errors
      }
      this._abortController = null;
    }
  }

  _connect() {
    if (!this._running) return;

    this._resolveDom();
    const url = this._resolveStreamUrl();
    if (!url) {
      this._scheduleReconnect(1000, 'Waiting for stream URL');
      return;
    }
    this._activeUrl = url;

    const sessionId = ++this._sessionId;
    this._connected = false;
    this._stalled = false;
    this._connectStartedAt = performance.now();
    this._firstByteAt = 0;

    const supportsFetchStream =
      typeof fetch === 'function' && typeof ReadableStream !== 'undefined';

    if (!supportsFetchStream || this._preferImgFallback) {
      this._startImgFallback(url, sessionId);
      return;
    }

    this._startFetchStream(url, sessionId);
  }

  async _startFetchStream(baseUrl, sessionId) {
    this._mode = 'fetch';
    this._teardownImgFallback();
    this._showCanvasElement();
    this._emitState('connecting', 'Connecting to MJPEG stream');

    const controller = new AbortController();
    this._abortController = controller;
    const streamUrl = this._withCacheBust(baseUrl);

    let reader = null;
    try {
      const response = await fetch(streamUrl, {
        method: 'GET',
        cache: 'no-store',
        mode: 'cors',
        signal: controller.signal,
      });

      if (sessionId !== this._sessionId || !this._running) return;

      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim());
      }

      this._consecutiveFetchFails = 0;
      reader = response.body.getReader();

      // Reusable compacting binary buffer for O(N) SOI..EOI scanning
      let buf = new Uint8Array(INITIAL_BUFFER_BYTES);
      let writePos = 0;
      let scanPos = 0;
      let soiIndex = -1;

      while (sessionId === this._sessionId && this._running) {
        const { value, done } = await reader.read();
        if (done) {
          throw new Error('MJPEG stream ended');
        }
        if (!value || value.byteLength === 0) continue;

        const now = performance.now();
        if (!this._firstByteAt) {
          this._firstByteAt = now;
          this._ttfbMs = Math.max(0, now - this._connectStartedAt);
        }
        this._lastByteAt = now;
        this._recordBytes(value.byteLength, now);

        // Grow or drop stale prefix if buffer would overflow
        const needed = writePos + value.byteLength;
        if (needed > buf.byteLength) {
          if (needed <= MAX_BUFFER_BYTES) {
            let nextSize = buf.byteLength;
            while (nextSize < needed) nextSize *= 2;
            nextSize = Math.min(nextSize, MAX_BUFFER_BYTES);
            const nextBuf = new Uint8Array(nextSize);
            nextBuf.set(buf.subarray(0, writePos), 0);
            buf = nextBuf;
          } else {
            // Malformed or oversized chunk — reset cleanly and keep tail
            const keep = Math.min(value.byteLength, MAX_BUFFER_BYTES);
            buf.set(value.subarray(value.byteLength - keep), 0);
            writePos = keep;
            scanPos = 0;
            soiIndex = -1;
            continue;
          }
        }

        buf.set(value, writePos);
        writePos += value.byteLength;

        // Extract all complete JPEG frames (`0xFF 0xD8 0xFF` ... `0xFF 0xD9`)
        while (true) {
          if (soiIndex === -1) {
            // Find JPEG Start-Of-Image (0xFF 0xD8 followed by 0xFF marker)
            let found = -1;
            const limit = writePos - 2;
            for (let i = scanPos; i < limit; i++) {
              if (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff) {
                found = i;
                break;
              }
            }

            if (found === -1) {
              // Discard already-scanned garbage before SOI, keeping last 2 bytes for split markers
              if (writePos > 2) {
                buf[0] = buf[writePos - 2];
                buf[1] = buf[writePos - 1];
                writePos = 2;
              }
              scanPos = 0;
              break;
            }

            // Compact SOI to index 0 for tighter memory locality
            if (found > 0) {
              buf.copyWithin(0, found, writePos);
              writePos -= found;
            }
            soiIndex = 0;
            scanPos = 2;
          }

          // Find JPEG End-Of-Image (0xFF 0xD9)
          let eoiIndex = -1;
          const eoiLimit = writePos - 1;
          for (let i = scanPos; i < eoiLimit; i++) {
            if (buf[i] === 0xff && buf[i + 1] === 0xd9) {
              eoiIndex = i;
              break;
            }
          }

          if (eoiIndex === -1) {
            // Keep 1-byte overlap in case 0xFF sits at the very end of the chunk
            scanPos = Math.max(2, writePos - 1);
            break;
          }

          const frameEnd = eoiIndex + 2;
          const frameBytes = buf.slice(soiIndex, frameEnd);

          // Compact remainder to front of buffer
          const remaining = writePos - frameEnd;
          if (remaining > 0) {
            buf.copyWithin(0, frameEnd, writePos);
          }
          writePos = remaining;
          soiIndex = -1;
          scanPos = 0;

          this._onJpegFrame(frameBytes, now, sessionId);
        }
      }
    } catch (err) {
      if (sessionId !== this._sessionId || !this._running) return;
      if (err && err.name === 'AbortError') return;

      this._connected = false;
      this._consecutiveFetchFails += 1;

      if (this._onError) {
        try {
          this._onError(err);
        } catch {
          // Ignore callback error
        }
      }

      // If fetch fails repeatedly (e.g. CORS block on direct URL), automatically try <img> fallback
      if (
        this._consecutiveFetchFails >= MAX_FETCH_FAILS_BEFORE_IMG_FALLBACK &&
        !this._lastFrameAt
      ) {
        this._preferImgFallback = true;
        this._emitState('fallback', 'Switching to <img> stream fallback');
        this._startImgFallback(baseUrl, sessionId);
        return;
      }

      this._scheduleReconnect(null, err?.message || 'Stream disconnected');
    } finally {
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          // Ignore reader cancel errors
        }
      }
    }
  }

  _onJpegFrame(frameBytes, receivedAt, sessionId) {
    if (sessionId !== this._sessionId || !this._running) return;

    this._lastJpegBytes = frameBytes;
    this._lastFrameBytes = frameBytes.byteLength;

    if (this._lastFrameAt > 0) {
      const interval = receivedAt - this._lastFrameAt;
      if (interval > 0 && interval < 10000) {
        this._frameIntervalMs =
          this._frameIntervalMs > 0
            ? this._frameIntervalMs * 0.75 + interval * 0.25
            : interval;
      }
    }

    this._lastFrameAt = receivedAt;
    this._frameCount += 1;
    this._frameTimestamps.push(receivedAt);
    this._pruneWindows(receivedAt);

    if (!this._connected) {
      this._connected = true;
      this._stalled = false;
      this._reconnectAttempts = 0;
      this._setPlaceholderVisible(false);
      this._emitState('live', 'Live MJPEG stream');
    }

    // Latest-frame-wins decode queue so heavy resolutions never accumulate lag
    if (this._decoding) {
      if (this._pendingFrame) {
        this._droppedFrames += 1;
      }
      this._pendingFrame = { bytes: frameBytes, receivedAt, sessionId };
      return;
    }

    this._decodeAndRender(frameBytes, receivedAt, sessionId);
  }

  async _decodeAndRender(frameBytes, receivedAt, sessionId) {
    this._decoding = true;
    const decodeStart = performance.now();

    try {
      const blob = new Blob([frameBytes], { type: 'image/jpeg' });
      const canvas = this.getCanvas();

      if (canvas) {
        const ctx = this._getCanvasContext(canvas);

        if (typeof createImageBitmap === 'function') {
          const bitmap = await createImageBitmap(blob);
          try {
            if (sessionId !== this._sessionId || !this._running) return;
            this._drawFrameToCanvas(canvas, ctx, bitmap, bitmap.width, bitmap.height);
          } finally {
            bitmap.close();
          }
        } else {
          // Fallback decode for older browsers without createImageBitmap
          const img = await this._decodeBlobWithImage(blob);
          if (sessionId !== this._sessionId || !this._running) return;
          this._drawFrameToCanvas(canvas, ctx, img, img.naturalWidth, img.naturalHeight);
        }

        const decodeElapsed = Math.max(0, performance.now() - decodeStart);
        this._decodeMs =
          this._decodeMs > 0 ? this._decodeMs * 0.75 + decodeElapsed * 0.25 : decodeElapsed;

        const baseLatency =
          this._frameIntervalMs > 0 ? this._frameIntervalMs : this._ttfbMs;
        const sampleLatency = baseLatency + this._decodeMs;
        this._latencyMs =
          this._latencyMs > 0 ? this._latencyMs * 0.7 + sampleLatency * 0.3 : sampleLatency;

        this._notifyFrameListeners(canvas, {
          width: this._width,
          height: this._height,
          bytes: frameBytes.byteLength,
          timestamp: receivedAt,
          decodeMs: decodeElapsed,
        });
      }
    } catch {
      // Corrupt partial JPEG frame — silently skip and continue on next frame
    } finally {
      this._decoding = false;
      if (this._pendingFrame && this._running) {
        const next = this._pendingFrame;
        this._pendingFrame = null;
        if (next.sessionId === this._sessionId) {
          this._decodeAndRender(next.bytes, next.receivedAt, next.sessionId);
        }
      }
    }
  }

  _drawFrameToCanvas(canvas, ctx, source, width, height) {
    if (!ctx || !width || !height) return;

    // Resize canvas ONLY when resolution changes to keep MediaRecorder captureStream() intact
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    ctx.drawImage(source, 0, 0, width, height);

    if (this._width !== width || this._height !== height) {
      this._width = width;
      this._height = height;
      this._renderResolutionHud();
    }
  }

  _decodeBlobWithImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
    });
  }

  // ---------------------------------------------------------------------------
  // Automatic <img> Fallback Mode
  // ---------------------------------------------------------------------------

  _startImgFallback(baseUrl, sessionId) {
    this._mode = 'img';
    this._abortFetch();
    this._emitState('connecting', 'Connecting via <img> fallback');

    const img = this._ensureFallbackImg();
    if (!img) {
      this._scheduleReconnect(1500, 'No canvas or image element available');
      return;
    }

    const canvas = this.getCanvas();
    if (canvas) {
      canvas.style.display = 'none';
      canvas.hidden = true;
      canvas.classList.add('hidden');
    }
    img.style.display = 'block';
    img.hidden = false;
    img.classList.remove('hidden');

    img.onload = () => {
      if (sessionId !== this._sessionId || !this._running) return;
      const now = performance.now();
      this._lastFrameAt = now;
      this._frameCount += 1;
      this._reconnectAttempts = 0;

      if (img.naturalWidth && img.naturalHeight) {
        this._width = img.naturalWidth;
        this._height = img.naturalHeight;
        this._renderResolutionHud();
      }

      if (!this._connected) {
        this._connected = true;
        this._stalled = false;
        this._setPlaceholderVisible(false);
        this._emitState('live', 'Live MJPEG (<img> fallback)');
      }

      this._updateHud();
    };

    img.onerror = () => {
      if (sessionId !== this._sessionId || !this._running) return;
      this._connected = false;
      this._preferImgFallback = false;
      this._scheduleReconnect(null, '<img> fallback failed');
    };

    img.src = this._withCacheBust(baseUrl);
  }

  _ensureFallbackImg() {
    this._resolveDom();
    if (this._fallbackImg) return this._fallbackImg;

    const existing =
      this.opts.fallbackImg ||
      document.getElementById('streamImg');

    if (existing) {
      this._fallbackImg = existing;
      return existing;
    }

    const canvas = this.getCanvas();
    if (!canvas || !canvas.parentElement) return null;

    const img = document.createElement('img');
    img.alt = 'ESP32-CAM Live Stream';
    img.decoding = 'async';
    img.style.width = '100%';
    img.style.height = '100%';
    img.style.objectFit = 'contain';
    img.style.display = 'none';

    canvas.parentElement.insertBefore(img, canvas.nextSibling);
    this._fallbackImg = img;
    this._createdFallbackImg = true;
    return img;
  }

  _teardownImgFallback() {
    if (this._imgRafId) {
      cancelAnimationFrame(this._imgRafId);
      this._imgRafId = null;
    }
    if (this._fallbackImg) {
      this._fallbackImg.onload = null;
      this._fallbackImg.onerror = null;
      this._fallbackImg.removeAttribute('src');
      this._fallbackImg.style.display = 'none';
      this._fallbackImg.hidden = true;
      this._fallbackImg.classList.add('hidden');
    }
  }

  _showCanvasElement() {
    const canvas = this.getCanvas();
    if (canvas) {
      canvas.style.display = 'block';
      canvas.hidden = false;
      canvas.classList.remove('hidden');
    }
  }

  // ---------------------------------------------------------------------------
  // 2.5s Stall / Freeze Watchdog & Reconnect Backoff
  // ---------------------------------------------------------------------------

  _watchdogTick() {
    if (!this._running || this._reconnectTimer || this._pausedByVisibility) return;
    if (typeof document !== 'undefined' && document.hidden) return;

    const now = performance.now();

    if (this._mode === 'fetch') {
      if (this._connected && this._lastFrameAt > 0) {
        const silentMs = now - this._lastFrameAt;
        if (silentMs >= this.stallTimeoutMs) {
          this._triggerStallRecovery(`Stream stalled (${Math.round(silentMs)}ms without frame)`);
        }
      } else if (!this._connected && this._connectStartedAt > 0) {
        const waitMs = now - this._connectStartedAt;
        if (waitMs >= this.connectTimeoutMs) {
          this._triggerStallRecovery(`Stream connect timeout (${Math.round(waitMs)}ms)`);
        }
      }
    } else if (this._mode === 'img' && !this._connected && this._connectStartedAt > 0) {
      if (now - this._connectStartedAt >= this.connectTimeoutMs) {
        this._preferImgFallback = false;
        this._triggerStallRecovery('<img> fallback timed out');
      }
    }
  }

  _triggerStallRecovery(reason) {
    this._stalled = true;
    this._connected = false;
    this._recoveries += 1;
    this._sessionId += 1;
    this._abortFetch();
    this._teardownImgFallback();

    this._emitState('recovering', reason);

    // Instant first recovery (250ms), then gentle exponential backoff
    const delayMs = this._reconnectAttempts === 0 ? 250 : this._computeBackoffMs();
    this._scheduleReconnect(delayMs, reason);
  }

  _scheduleReconnect(explicitDelayMs, reason) {
    if (!this._running) return;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }

    const delayMs =
      typeof explicitDelayMs === 'number' && explicitDelayMs >= 0
        ? explicitDelayMs
        : this._computeBackoffMs();

    this._reconnectAttempts += 1;
    this._emitState('reconnecting', `${reason} — retrying in ${delayMs}ms`);

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._running) {
        this._connect();
      }
    }, delayMs);
  }

  _computeBackoffMs() {
    const attempt = Math.min(this._reconnectAttempts, 5);
    return Math.min(4000, 300 * Math.pow(2, attempt));
  }

  _handleVisibilityChange() {
    if (typeof document === 'undefined' || !this._running) return;

    if (document.hidden) {
      // Grace period before pausing background tab stream so quick tab switches stay seamless
      if (!this._hiddenPauseTimer && !this._pausedByVisibility && !this._hasLiveCaptureTrack()) {
        this._hiddenPauseTimer = setTimeout(() => {
          this._hiddenPauseTimer = null;
          if (!this._running || !document.hidden || this._hasLiveCaptureTrack()) return;
          this._pausedByVisibility = true;
          this._connected = false;
          this._stalled = false;
          this._sessionId += 1;
          if (this._reconnectTimer) {
            clearTimeout(this._reconnectTimer);
            this._reconnectTimer = null;
          }
          this._abortFetch();
          this._teardownImgFallback();
          this._emitState('paused', 'Stream paused while tab is hidden');
        }, HIDDEN_PAUSE_GRACE_MS);
      }
      return;
    }

    // Tab returned to foreground
    if (this._hiddenPauseTimer) {
      clearTimeout(this._hiddenPauseTimer);
      this._hiddenPauseTimer = null;
    }

    if (this._pausedByVisibility) {
      this._pausedByVisibility = false;
      this._reconnectAttempts = 0;
      this._connect();
      return;
    }

    const now = performance.now();
    if (this._mode === 'fetch') {
      if (this._lastFrameAt > 0 && now - this._lastFrameAt >= this.stallTimeoutMs) {
        this._triggerStallRecovery('Tab resumed after stream pause');
      } else if (!this._connected && !this._reconnectTimer && this._connectStartedAt > 0 && now - this._connectStartedAt >= this.connectTimeoutMs) {
        this._triggerStallRecovery('Tab resumed after connect timeout');
      }
    } else if (this._mode === 'img' && !this._connected && !this._reconnectTimer) {
      this._triggerStallRecovery('Tab resumed in <img> fallback');
    }
  }

  // ---------------------------------------------------------------------------
  // Telemetry & HUD Rendering
  // ---------------------------------------------------------------------------

  _recordBytes(count, ts) {
    this._byteSamples.push({ ts, bytes: count });
    this._pruneWindows(ts);
  }

  _pruneWindows(now) {
    const cutoff = now - METRICS_WINDOW_MS;
    while (this._frameTimestamps.length > 0 && this._frameTimestamps[0] < cutoff) {
      this._frameTimestamps.shift();
    }
    while (this._byteSamples.length > 0 && this._byteSamples[0].ts < cutoff) {
      this._byteSamples.shift();
    }
  }

  _recomputeMetrics(now) {
    this._pruneWindows(now);

    // Exact jitter-free sliding-window FPS
    const ts = this._frameTimestamps;
    if (ts.length >= 2) {
      const first = ts[0];
      const last = ts[ts.length - 1];
      const innerSpan = last - first;
      const avgInterval = innerSpan / (ts.length - 1);
      const sinceLast = Math.max(0, now - last);
      const stallPenalty = Math.max(0, sinceLast - avgInterval);
      const denomMs = Math.max(innerSpan + stallPenalty, 100);
      this._actualFps = ((ts.length - 1) * 1000) / denomMs;
    } else if (ts.length === 1) {
      const age = Math.max(250, now - ts[0]);
      this._actualFps = age < this.stallTimeoutMs ? 1000 / age : 0;
    } else {
      this._actualFps = 0;
    }

    // Exact live bitrate (KB/s)
    const bs = this._byteSamples;
    if (bs.length > 0) {
      let totalBytes = 0;
      for (let i = 0; i < bs.length; i++) {
        totalBytes += bs[i].bytes;
      }
      const spanMs = Math.max(250, Math.min(METRICS_WINDOW_MS, now - bs[0].ts));
      this._bytesPerSec = (totalBytes * 1000) / spanMs;
      this._bitrateKBps = this._bytesPerSec / 1024;
    } else {
      this._bytesPerSec = 0;
      this._bitrateKBps = 0;
    }
  }

  _resetLiveMetrics() {
    this._frameTimestamps = [];
    this._byteSamples = [];
    this._actualFps = 0;
    this._bitrateKBps = 0;
    this._bytesPerSec = 0;
    this._latencyMs = 0;
    this._decodeMs = 0;
    this._ttfbMs = 0;
    this._frameIntervalMs = 0;
  }

  _updateHud() {
    this._resolveDom();

    // #hudActualFps
    const fpsEl = this._dom.hudActualFps;
    if (fpsEl) {
      if (this._mode === 'img' && this._connected) {
        fpsEl.textContent = this._hasSiblingUnit(fpsEl, 'fps') ? 'IMG' : 'IMG Live';
      } else if (this._connected || this._actualFps > 0) {
        const val = this._actualFps.toFixed(1);
        fpsEl.textContent = this._hasSiblingUnit(fpsEl, 'fps') ? val : `${val} FPS`;
      } else {
        fpsEl.textContent = this._hasSiblingUnit(fpsEl, 'fps') ? '--' : '-- FPS';
      }
      this._updateFpsHealthIndicator();
    }

    // #hudExpectedFps
    this._renderExpectedFpsHud();

    // #hudBitrate
    const brEl = this._dom.hudBitrate;
    if (brEl) {
      if (this._connected && this._mode === 'fetch') {
        const fixedUnit = this._hasSiblingUnit(brEl, 'kb/s');
        if (fixedUnit) {
          brEl.textContent = this._bitrateKBps.toFixed(1);
        } else if (this._bitrateKBps >= 1024) {
          brEl.textContent = `${(this._bitrateKBps / 1024).toFixed(2)} MB/s`;
        } else {
          brEl.textContent = `${this._bitrateKBps.toFixed(1)} KB/s`;
        }
      } else {
        brEl.textContent = this._hasSiblingUnit(brEl, 'kb/s') ? '--' : '-- KB/s';
      }
    }

    // #hudRes
    this._renderResolutionHud();

    // #hudLatency
    const latEl = this._dom.hudLatency;
    if (latEl) {
      if (this._connected && this._mode === 'fetch' && this._latencyMs > 0) {
        const ms = Math.round(this._latencyMs);
        latEl.textContent = this._hasSiblingUnit(latEl, 'ms') ? String(ms) : `${ms} ms`;
      } else {
        latEl.textContent = this._hasSiblingUnit(latEl, 'ms') ? '--' : '-- ms';
      }
    }
  }

  _renderExpectedFpsHud() {
    this._resolveDom();
    const el = this._dom.hudExpectedFps;
    if (!el) return;

    let text = this._expectedFpsLabel || '--';
    if (this._hasSiblingUnit(el, 'fps')) {
      text = text.replace(/\s*FPS$/i, '').trim() || '--';
    } else if (text !== '--' && !/^(План|Expected|Exp)\s*:/i.test(text)) {
      text = `План: ${text}`;
    }
    el.textContent = text;
  }

  _renderResolutionHud() {
    this._resolveDom();
    const el = this._dom.hudRes;
    if (!el) return;
    if (this._width > 0 && this._height > 0) {
      const label = this._resolutionNameFor(this._width, this._height);
      el.textContent = label ? `${label} ${this._width}×${this._height}` : `${this._width}×${this._height}`;
    } else {
      el.textContent = '--';
    }
  }

  _resolutionNameFor(w, h) {
    const key = `${w}x${h}`;
    switch (key) {
      case '96x96': return '96×96';
      case '160x120': return 'QQVGA';
      case '176x144': return 'QCIF';
      case '240x176': return 'HQVGA';
      case '240x240': return '240×240';
      case '320x240': return 'QVGA';
      case '400x296': return 'CIF';
      case '480x320': return 'HVGA';
      case '640x480': return 'VGA';
      case '800x600': return 'SVGA';
      case '1024x768': return 'XGA';
      case '1280x720': return 'HD';
      case '1280x1024': return 'SXGA';
      case '1600x1200': return 'UXGA';
      default: return '';
    }
  }

  _updateFpsHealthIndicator() {
    const fpsEl = this._dom.hudActualFps;
    if (!fpsEl) return;

    if (!this._connected || this._expectedFps <= 0 || this._mode !== 'fetch') {
      fpsEl.removeAttribute('data-health');
      return;
    }

    const ratio = this._actualFps / this._expectedFps;
    const health = ratio >= 0.75 ? 'good' : ratio >= 0.45 ? 'warn' : 'poor';
    fpsEl.setAttribute('data-health', health);
  }

  _setPlaceholderVisible(visible) {
    this._resolveDom();
    const el = this._dom.placeholder;
    if (!el) return;
    el.hidden = !visible;
    el.classList.toggle('hidden', !visible);
    el.style.display = visible ? '' : 'none';
  }

  _hasSiblingUnit(el, unitLower) {
    if (this._unitHints.has(el)) {
      return this._unitHints.get(el);
    }
    const nextText = (el.nextSibling && el.nextSibling.textContent) || '';
    const hasUnit = nextText.toLowerCase().includes(unitLower);
    this._unitHints.set(el, hasUnit);
    return hasUnit;
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  _resolveDom() {
    if (typeof document === 'undefined') return;
    const o = this.opts;
    this._dom.canvas = this._dom.canvas || o.canvas || document.getElementById('streamCanvas');
    this._fallbackImg =
      this._fallbackImg ||
      o.fallbackImg ||
      document.getElementById('streamImg');
    this._dom.placeholder =
      this._dom.placeholder || o.placeholder || document.getElementById('streamPlaceholder');
    this._dom.hudActualFps =
      this._dom.hudActualFps || o.hudActualFps || document.getElementById('hudActualFps');
    this._dom.hudExpectedFps =
      this._dom.hudExpectedFps || o.hudExpectedFps || document.getElementById('hudExpectedFps');
    this._dom.hudBitrate =
      this._dom.hudBitrate || o.hudBitrate || document.getElementById('hudBitrate');
    this._dom.hudRes = this._dom.hudRes || o.hudRes || document.getElementById('hudRes');
    this._dom.hudLatency =
      this._dom.hudLatency || o.hudLatency || document.getElementById('hudLatency');
  }

  _getCanvasContext(canvas) {
    if (this._ctx && this._ctx.canvas === canvas) {
      return this._ctx;
    }
    this._ctx = canvas.getContext('2d', { alpha: false });
    return this._ctx;
  }

  _resolveStreamUrl() {
    if (this._streamUrl) return this._streamUrl;
    if (this._getStreamUrlFn) {
      const u = this._getStreamUrlFn();
      if (u) return u;
    }
    if (this.api) {
      if (typeof this.api.getStreamUrl === 'function') return this.api.getStreamUrl();
      if (typeof this.api.espStreamUrl === 'function') return this.api.espStreamUrl();
      if (typeof this.api.getEspStreamUrl === 'function') return this.api.getEspStreamUrl();
      if (typeof this.api.streamUrl === 'string') return this.api.streamUrl;
    }
    return '';
  }

  _resolveSnapshotUrl() {
    if (this.api) {
      if (typeof this.api.getSnapshotUrl === 'function') return this.api.getSnapshotUrl();
      if (typeof this.api.getJpgUrl === 'function') return this.api.getJpgUrl();
      if (typeof this.api.espUrl === 'function') return this.api.espUrl('/api/snapshot');
    }
    const streamUrl = this._resolveStreamUrl();
    if (!streamUrl) return '';
    if (streamUrl.includes('/esp-stream')) {
      return streamUrl.replace('/esp-stream', '/esp-jpg');
    }
    if (streamUrl.endsWith('/stream')) {
      return `${streamUrl.slice(0, -7)}/jpg`;
    }
    return '';
  }

  _withCacheBust(url) {
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}_t=${Date.now()}`;
  }

  _emitState(state, detail) {
    if (this._onStateChange) {
      try {
        this._onStateChange({ state, detail, stats: this.getStats() });
      } catch {
        // Ignore callback errors
      }
    }
  }

  _notifyFrameListeners(canvas, meta) {
    if (this._onFrame) {
      try {
        this._onFrame(canvas, meta);
      } catch {
        // Ignore callback errors
      }
    }
    for (const fn of this._frameListeners) {
      try {
        fn(canvas, meta);
      } catch {
        // Ignore subscriber errors
      }
    }
  }
}

export default StreamEngine;

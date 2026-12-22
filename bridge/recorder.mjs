/**
 * LocalRecorder — Zero-dependency Node.js ESM media recorder for Mac Local Bridge.
 *
 * Captures photos, records H.264 MP4 videos from the shared MJPEG fan-out stream
 * (zero extra load on ESP32-CAM), and runs interval timelapses with automatic
 * FFmpeg MP4 compilation.
 */

import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

const SUBDIRS = ["photos", "videos", "timelapses"];
const FFMPEG_EXIT_TIMEOUT_MS = 8000;
const FFMPEG_KILL_GRACE_MS = 1500;
const STDERR_TAIL_LIMIT = 4096;

/**
 * Format a Date as YYYYMMDD_HHMMSS in local time.
 * @param {Date} [date]
 * @returns {string}
 */
function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const mi = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `${yyyy}${mm}${dd}_${hh}${mi}${ss}`;
}

/**
 * Sanitize filename prefix so it cannot introduce path separators or unsafe chars.
 * @param {unknown} raw
 * @param {string} fallback
 * @returns {string}
 */
function sanitizePrefix(raw, fallback) {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return cleaned || fallback;
}

/**
 * Clamp a numeric option safely.
 * @param {unknown} val
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampNumber(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Normalize a JPEG buffer from Buffer or Uint8Array and validate JPEG SOI marker (FF D8).
 * @param {unknown} input
 * @returns {Buffer | null}
 */
function toValidJpegBuffer(input) {
  if (!input) return null;
  let buf = null;
  if (Buffer.isBuffer(input)) {
    buf = input;
  } else if (input instanceof Uint8Array) {
    buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (!buf || buf.length < 4) return null;
  // JPEG SOI marker: 0xFF 0xD8
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  return buf;
}

/**
 * Safely stat file size in bytes (returns 0 if missing or inaccessible).
 * @param {string} absPath
 * @returns {number}
 */
function safeFileSize(absPath) {
  try {
    return fs.statSync(absPath).size;
  } catch {
    return 0;
  }
}

/**
 * Append to a bounded tail string for ffmpeg stderr diagnostics.
 * @param {string} current
 * @param {Buffer|string} chunk
 * @returns {string}
 */
function appendTail(current, chunk) {
  const next = current + chunk.toString("utf8");
  if (next.length <= STDERR_TAIL_LIMIT) return next;
  return next.slice(next.length - STDERR_TAIL_LIMIT);
}

/**
 * Resolve a unique path inside `dir` given base name and extension (avoids overwriting
 * files or folders created within the same second).
 * @param {string} dir
 * @param {string} baseName
 * @param {string} ext - Including leading dot, or "" for directories
 * @returns {{ name: string, absPath: string }}
 */
function uniqueNameInDir(dir, baseName, ext = "") {
  let candidate = `${baseName}${ext}`;
  let absPath = path.join(dir, candidate);
  if (!fs.existsSync(absPath)) {
    return { name: candidate, absPath };
  }
  for (let i = 1; i <= 999; i++) {
    const suffix = String(i).padStart(2, "0");
    candidate = `${baseName}_${suffix}${ext}`;
    absPath = path.join(dir, candidate);
    if (!fs.existsSync(absPath)) {
      return { name: candidate, absPath };
    }
  }
  candidate = `${baseName}_${Date.now()}${ext}`;
  return { name: candidate, absPath: path.join(dir, candidate) };
}

export class LocalRecorder extends EventEmitter {
  /**
   * @param {string} recordingsDir
   * @param {(() => (Buffer | Promise<Buffer | null> | null)) | null} [getLatestFrameFn]
   * @param {((listener?: (buf: Buffer) => void) => unknown) | null} [subscribeStreamFn]
   * @param {((listener?: (buf: Buffer) => void) => unknown) | null} [unsubscribeStreamFn]
   */
  constructor(
    recordingsDir,
    getLatestFrameFn = null,
    subscribeStreamFn = null,
    unsubscribeStreamFn = null
  ) {
    super();

    if (!recordingsDir || typeof recordingsDir !== "string") {
      throw new Error("LocalRecorder requires a valid recordingsDir path");
    }

    this.recordingsDir = path.resolve(recordingsDir);
    this.getLatestFrameFn = typeof getLatestFrameFn === "function" ? getLatestFrameFn : null;
    this.subscribeStreamFn = typeof subscribeStreamFn === "function" ? subscribeStreamFn : null;
    this.unsubscribeStreamFn = typeof unsubscribeStreamFn === "function" ? unsubscribeStreamFn : null;

    // Bound frame listener used when subscribing to the shared MJPEG fan-out stream.
    this._frameListener = (jpegBuffer) => this.onFrame(jpegBuffer);
    this._streamSubscribed = false;
    this._streamUnsubHandle = null;

    // Cache of the most recent valid JPEG frame pushed via onFrame().
    this._lastFrame = null;
    this._lastFrameAt = 0;

    // Active recording states
    this._video = null;
    this._videoStopPromise = null;
    this._lastVideoSummary = null;

    this._timelapse = null;
    this._timelapseStopPromise = null;
    this._lastTimelapseSummary = null;

    // Ensure root + photos/, videos/, timelapses/ directories exist
    this._ensureDirectories();

    // Detect ffmpeg availability synchronously on startup
    const ffInfo = this._detectFfmpeg();
    this.hasFfmpeg = ffInfo.available;
    this.ffmpegPath = ffInfo.path;
    this.ffmpegVersion = ffInfo.version;
  }

  /**
   * Alias for hasFfmpeg for convenience with bridge health checks.
   * @returns {boolean}
   */
  get ffmpegAvailable() {
    return this.hasFfmpeg;
  }

  /**
   * Ensure recordingsDir and standard subdirectories exist.
   */
  _ensureDirectories() {
    fs.mkdirSync(this.recordingsDir, { recursive: true });
    for (const sub of SUBDIRS) {
      fs.mkdirSync(path.join(this.recordingsDir, sub), { recursive: true });
    }
  }

  /**
   * Detect ffmpeg binary via `ffmpeg -version`, checking PATH and common macOS locations.
   * @returns {{ available: boolean, path: string | null, version: string | null }}
   */
  _detectFfmpeg() {
    const candidates = [
      "ffmpeg",
      "/opt/homebrew/bin/ffmpeg",
      "/usr/local/bin/ffmpeg",
      "/usr/bin/ffmpeg",
    ];

    for (const bin of candidates) {
      try {
        const res = spawnSync(bin, ["-version"], {
          encoding: "utf8",
          timeout: 4000,
          stdio: ["ignore", "pipe", "pipe"],
        });
        if (!res.error && res.status === 0) {
          const firstLine = (res.stdout || "").split(/\r?\n/)[0]?.trim() || "ffmpeg";
          const match = firstLine.match(/ffmpeg version\s+([^\s]+)/i);
          return {
            available: true,
            path: bin,
            version: match ? match[1] : firstLine,
          };
        }
      } catch {
        // Try next candidate
      }
    }

    return { available: false, path: null, version: null };
  }

  /**
   * Resolve a subdirectory inside recordingsDir safely (prevents path traversal).
   * @param {string} folder
   * @param {string} defaultFolder
   * @returns {{ absDir: string, relDir: string }}
   */
  _resolveSubdir(folder, defaultFolder) {
    const raw = String(folder ?? defaultFolder)
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .trim();
    const candidate = raw || defaultFolder;
    const absDir = path.resolve(this.recordingsDir, candidate);
    const rel = path.relative(this.recordingsDir, absDir);

    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Invalid target folder outside recordings directory: ${folder}`);
    }

    fs.mkdirSync(absDir, { recursive: true });
    const relDir = rel ? rel.split(path.sep).join("/") : "";
    return { absDir, relDir };
  }

  /**
   * Convert an absolute path inside recordingsDir to a POSIX relative path.
   * @param {string} absPath
   * @returns {string}
   */
  _toRelPath(absPath) {
    return path.relative(this.recordingsDir, absPath).split(path.sep).join("/");
  }

  /**
   * Subscribe to the shared MJPEG stream fan-out (idempotent).
   */
  _subscribeStream() {
    if (this._streamSubscribed) return;
    this._streamSubscribed = true;
    if (this.subscribeStreamFn) {
      try {
        const handle = this.subscribeStreamFn(this._frameListener);
        if (typeof handle === "function") {
          this._streamUnsubHandle = handle;
        }
      } catch (err) {
        this._streamSubscribed = false;
        throw err;
      }
    }
  }

  /**
   * Unsubscribe from the shared MJPEG stream fan-out (idempotent).
   */
  _unsubscribeStream() {
    if (!this._streamSubscribed) return;
    this._streamSubscribed = false;
    const handle = this._streamUnsubHandle;
    this._streamUnsubHandle = null;

    try {
      if (this.unsubscribeStreamFn) {
        this.unsubscribeStreamFn(this._frameListener);
      } else if (typeof handle === "function") {
        handle();
      }
    } catch {
      // Ignore cleanup errors during unsubscribe
    }
  }

  /**
   * Grab the latest JPEG frame using getLatestFrameFn (sync or async), falling back
   * to the most recently received frame via onFrame().
   * @returns {Promise<Buffer | null>}
   */
  async _grabFrame() {
    if (this.getLatestFrameFn) {
      try {
        const raw = await Promise.resolve(this.getLatestFrameFn());
        const valid = toValidJpegBuffer(raw);
        if (valid) {
          this._lastFrame = valid;
          this._lastFrameAt = Date.now();
          return valid;
        }
      } catch {
        // Fall back to cached frame if available
      }
    }
    if (this._lastFrame && Date.now() - this._lastFrameAt <= 5000) {
      return this._lastFrame;
    }
    return null;
  }

  /**
   * Emit a status snapshot event for listeners (e.g. /ws/events).
   */
  _emitStatus() {
    this.emit("status", this.getStatus());
  }

  /**
   * Capture a single JPEG photo to `recordingsDir/<folder>/<prefix>_YYYYMMDD_HHMMSS.jpg`.
   *
   * @param {{ folder?: string, prefix?: string }} [options]
   * @returns {Promise<{ ok: boolean, path?: string, full_path?: string, name?: string, size?: number, error?: string }>}
   */
  async capturePhoto({ folder = "photos", prefix = "IMG" } = {}) {
    let dirInfo;
    try {
      dirInfo = this._resolveSubdir(folder, "photos");
    } catch (err) {
      return { ok: false, error: err.message };
    }

    const frame = await this._grabFrame();
    if (!frame) {
      return {
        ok: false,
        error: "No JPEG frame available from ESP32-CAM",
      };
    }

    const safePrefix = sanitizePrefix(prefix, "IMG");
    const baseName = `${safePrefix}_${formatTimestamp()}`;
    const { name, absPath } = uniqueNameInDir(dirInfo.absDir, baseName, ".jpg");

    try {
      await fs.promises.writeFile(absPath, frame);
    } catch (err) {
      return {
        ok: false,
        error: `Failed to save photo: ${err.message}`,
      };
    }

    const relPath = this._toRelPath(absPath);
    const result = {
      ok: true,
      path: relPath,
      full_path: absPath,
      name,
      size: frame.length,
    };

    this.emit("photo", result);
    this._emitStatus();
    return result;
  }

  /**
   * Start recording live video from the shared MJPEG fan-out stream.
   * Uses FFmpeg to transcode MJPEG -> H.264 MP4 with +faststart, or falls back to
   * raw `.mjpeg` if FFmpeg is not installed.
   *
   * @param {{ fps?: number, max_duration_s?: number, prefix?: string, quality?: number }} [options]
   * @returns {Promise<object>}
   */
  async startVideo({
    fps = 15,
    max_duration_s = 300,
    prefix = "VID",
    quality = 23,
  } = {}) {
    if (this._video && this._video.active) {
      return {
        ok: false,
        error: "Video recording is already active",
        ...this.getStatus().video,
      };
    }

    // If a previous stop is still finalizing, wait for it first.
    if (this._videoStopPromise) {
      await this._videoStopPromise;
    }

    this._ensureDirectories();

    const targetFps = clampNumber(fps, 15, 1, 60);
    const maxDurationS = clampNumber(max_duration_s, 300, 0, 86400);
    const crf = Math.round(clampNumber(quality, 23, 0, 51));
    const safePrefix = sanitizePrefix(prefix, "VID");

    const videosDir = path.join(this.recordingsDir, "videos");
    const useFfmpeg = this.hasFfmpeg && Boolean(this.ffmpegPath);
    const ext = useFfmpeg ? ".mp4" : ".mjpeg";
    const format = useFfmpeg ? "mp4" : "mjpeg";
    const baseName = `${safePrefix}_${formatTimestamp()}`;
    const { name, absPath } = uniqueNameInDir(videosDir, baseName, ext);
    const relPath = this._toRelPath(absPath);

    const session = {
      active: true,
      stopping: false,
      format,
      file: relPath,
      name,
      absPath,
      fps: targetFps,
      quality: crf,
      max_duration_s: maxDurationS,
      startedAt: Date.now(),
      frames: 0,
      dropped: 0,
      bytesWritten: 0,
      minFrameIntervalMs: targetFps > 0 ? 1000 / targetFps : 0,
      nextFrameAt: 0,
      backpressure: false,
      proc: null,
      rawStream: null,
      stderrTail: "",
      exitCode: null,
      exitSignal: null,
      exited: false,
      exitPromise: null,
      autoStopTimer: null,
    };

    if (useFfmpeg) {
      const args = [
        "-y",
        "-f",
        "mjpeg",
        "-use_wallclock_as_timestamps",
        "1",
        "-i",
        "pipe:0",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        String(crf),
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        absPath,
      ];

      let proc;
      try {
        proc = spawn(this.ffmpegPath, args, {
          stdio: ["pipe", "ignore", "pipe"],
        });
      } catch (err) {
        return {
          ok: false,
          error: `Failed to spawn ffmpeg: ${err.message}`,
        };
      }

      session.proc = proc;

      proc.stderr.on("data", (chunk) => {
        session.stderrTail = appendTail(session.stderrTail, chunk);
      });

      proc.stdin.on("drain", () => {
        session.backpressure = false;
      });

      proc.stdin.on("error", (err) => {
        // EPIPE / ERR_STREAM_DESTROYED can occur if ffmpeg exits early; do not crash Node.
        if (err && err.code !== "EPIPE" && err.code !== "ERR_STREAM_DESTROYED") {
          session.stderrTail = appendTail(session.stderrTail, `\n[stdin error] ${err.message}\n`);
        }
      });

      session.exitPromise = new Promise((resolve) => {
        const finalizeExit = (code, signal, spawnErr = null) => {
          if (session.exited) return;
          session.exited = true;
          session.exitCode = code;
          session.exitSignal = signal;
          if (spawnErr) {
            session.stderrTail = appendTail(session.stderrTail, `\n[spawn error] ${spawnErr.message}\n`);
          }
          resolve({ code, signal, error: spawnErr });

          // Handle unexpected ffmpeg exit while still actively recording
          if (this._video === session && !session.stopping) {
            this._handleUnexpectedVideoExit(session, code, signal, spawnErr);
          }
        };

        proc.once("error", (err) => finalizeExit(-1, null, err));
        proc.once("close", (code, signal) => finalizeExit(code, signal, null));
      });
    } else {
      let rawStream;
      try {
        rawStream = fs.createWriteStream(absPath);
      } catch (err) {
        return {
          ok: false,
          error: `Failed to open MJPEG output file: ${err.message}`,
        };
      }

      session.rawStream = rawStream;

      rawStream.on("drain", () => {
        session.backpressure = false;
      });

      session.exitPromise = new Promise((resolve) => {
        const done = (err = null) => {
          if (session.exited) return;
          session.exited = true;
          session.exitCode = err ? 1 : 0;
          resolve({ code: session.exitCode, signal: null, error: err });
          if (err && this._video === session && !session.stopping) {
            this._handleUnexpectedVideoExit(session, 1, null, err);
          }
        };
        rawStream.once("error", (err) => done(err));
        rawStream.once("close", () => done(null));
      });
    }

    this._video = session;

    // Subscribe to shared MJPEG fan-out stream (zero extra load on ESP32)
    try {
      this._subscribeStream();
    } catch (err) {
      this._video = null;
      if (session.proc && !session.exited) {
        try {
          session.proc.stdin.end();
          session.proc.kill("SIGTERM");
        } catch {
          // ignore
        }
      } else if (session.rawStream) {
        try {
          session.rawStream.destroy();
        } catch {
          // ignore
        }
      }
      return {
        ok: false,
        error: `Failed to subscribe to MJPEG stream: ${err.message}`,
      };
    }

    // Configure auto-stop timer at max_duration_s
    if (maxDurationS > 0) {
      session.autoStopTimer = setTimeout(() => {
        if (this._video === session && session.active && !session.stopping) {
          this.stopVideo().catch((err) => {
            this.emit("video:error", { error: err.message, file: session.file });
          });
        }
      }, maxDurationS * 1000);
    }

    const startResult = {
      ok: true,
      active: true,
      file: relPath,
      full_path: absPath,
      name,
      format,
      fps: targetFps,
      quality: crf,
      max_duration_s: maxDurationS,
      ffmpeg: useFfmpeg,
    };

    this.emit("video:start", startResult);
    this._emitStatus();
    return startResult;
  }

  /**
   * Clean up state if ffmpeg or file stream exits unexpectedly mid-recording.
   * @param {object} session
   * @param {number | null} code
   * @param {string | null} signal
   * @param {Error | null} spawnErr
   */
  _handleUnexpectedVideoExit(session, code, signal, spawnErr) {
    if (session.autoStopTimer) {
      clearTimeout(session.autoStopTimer);
      session.autoStopTimer = null;
    }
    session.active = false;
    session.stopping = false;
    this._unsubscribeStream();

    const elapsed_s = Number(((Date.now() - session.startedAt) / 1000).toFixed(2));
    const size = safeFileSize(session.absPath);
    const summary = {
      ok: false,
      file: session.file,
      full_path: session.absPath,
      name: session.name,
      format: session.format,
      frames: session.frames,
      dropped: session.dropped,
      elapsed_s,
      size,
      ffmpeg_code: code,
      error:
        spawnErr?.message ||
        `Recorder exited unexpectedly (code=${code}, signal=${signal || "none"})`,
    };

    if (this._video === session) {
      this._video = null;
    }
    this._lastVideoSummary = summary;
    this.emit("video:error", summary);
    this.emit("video:stop", summary);
    this._emitStatus();
  }

  /**
   * Stop the active video recording cleanly, closing ffmpeg.stdin and waiting up to
   * 8 seconds for FFmpeg to finalize the MP4 `moov` atom.
   *
   * @returns {Promise<{ ok: boolean, file: string | null, name?: string | null, full_path?: string | null, frames: number, elapsed_s: number, size: number, error?: string }>}
   */
  async stopVideo() {
    if (this._videoStopPromise) {
      return this._videoStopPromise;
    }

    const session = this._video;
    if (!session || !session.active) {
      return {
        ok: false,
        error: "No active video recording",
        file: null,
        frames: 0,
        elapsed_s: 0,
        size: 0,
      };
    }

    this._videoStopPromise = (async () => {
      session.stopping = true;

      if (session.autoStopTimer) {
        clearTimeout(session.autoStopTimer);
        session.autoStopTimer = null;
      }

      this._unsubscribeStream();
      this._emitStatus();

      if (session.proc) {
        const proc = session.proc;
        try {
          if (proc.stdin && !proc.stdin.destroyed && !proc.stdin.writableEnded) {
            proc.stdin.end();
          }
        } catch {
          // Ignore if already closed
        }

        // Wait up to 8s for ffmpeg to flush buffers and finalize MP4 moov atom
        let timedOut = false;
        let timeoutHandle = null;
        const timeoutPromise = new Promise((resolve) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            resolve({ timedOut: true });
          }, FFMPEG_EXIT_TIMEOUT_MS);
        });

        await Promise.race([session.exitPromise, timeoutPromise]);
        if (timeoutHandle) clearTimeout(timeoutHandle);

        if (timedOut && !session.exited) {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
          let killTimer = null;
          await Promise.race([
            session.exitPromise,
            new Promise((resolve) => {
              killTimer = setTimeout(resolve, FFMPEG_KILL_GRACE_MS);
            }),
          ]);
          if (killTimer) clearTimeout(killTimer);

          if (!session.exited) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // ignore
            }
            await Promise.race([
              session.exitPromise,
              new Promise((resolve) => setTimeout(resolve, 500)),
            ]);
          }
        }
      } else if (session.rawStream) {
        const stream = session.rawStream;
        try {
          if (!stream.destroyed && !stream.writableEnded) {
            stream.end();
          }
        } catch {
          // ignore
        }

        let timeoutHandle = null;
        await Promise.race([
          session.exitPromise,
          new Promise((resolve) => {
            timeoutHandle = setTimeout(resolve, FFMPEG_EXIT_TIMEOUT_MS);
          }),
        ]);
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }

      session.active = false;
      session.stopping = false;
      if (this._video === session) {
        this._video = null;
      }

      const elapsed_s = Number(((Date.now() - session.startedAt) / 1000).toFixed(2));
      const size = safeFileSize(session.absPath);

      const result = {
        ok: true,
        file: session.file,
        full_path: session.absPath,
        name: session.name,
        format: session.format,
        frames: session.frames,
        dropped: session.dropped,
        elapsed_s,
        size,
        ffmpeg_code: session.exitCode,
      };

      if (session.frames === 0) {
        result.warning = "No JPEG frames were received before stopping video recording";
      }

      this._lastVideoSummary = result;
      this.emit("video:stop", result);
      this._emitStatus();
      return result;
    })();

    try {
      return await this._videoStopPromise;
    } finally {
      this._videoStopPromise = null;
    }
  }

  /**
   * Start a local timelapse session capturing sequential JPEG frames into
   * `timelapses/<prefix>_YYYYMMDD_HHMMSS/frame_00001.jpg`, etc.
   *
   * @param {{ interval_ms?: number, max_frames?: number, output_fps?: number, compile_mp4?: boolean, prefix?: string }} [options]
   * @returns {Promise<object>}
   */
  async startTimelapse({
    interval_ms = 5000,
    max_frames = 0,
    output_fps = 24,
    compile_mp4 = true,
    prefix = "TL",
  } = {}) {
    if (this._timelapse && this._timelapse.active) {
      return {
        ok: false,
        error: "Timelapse is already active",
        ...this.getStatus().timelapse,
      };
    }

    if (this._timelapseStopPromise) {
      await this._timelapseStopPromise;
    }

    this._ensureDirectories();

    const intervalMs = Math.round(clampNumber(interval_ms, 5000, 200, 86400000));
    const maxFrames = Math.round(clampNumber(max_frames, 0, 0, 1000000));
    const outputFps = clampNumber(output_fps, 24, 1, 60);
    const compileMp4 = Boolean(compile_mp4);
    const safePrefix = sanitizePrefix(prefix, "TL");

    const timelapsesRoot = path.join(this.recordingsDir, "timelapses");
    const baseName = `${safePrefix}_${formatTimestamp()}`;
    const { name: sessionName, absPath: absDir } = uniqueNameInDir(timelapsesRoot, baseName, "");

    try {
      fs.mkdirSync(absDir, { recursive: true });
    } catch (err) {
      return {
        ok: false,
        error: `Failed to create timelapse directory: ${err.message}`,
      };
    }

    const relDir = this._toRelPath(absDir);

    const session = {
      active: true,
      stopping: false,
      compiling: false,
      sessionName,
      dir: relDir,
      absDir,
      file: null,
      interval_ms: intervalMs,
      max_frames: maxFrames,
      output_fps: outputFps,
      compile_mp4: compileMp4,
      startedAt: Date.now(),
      frames: 0,
      errors: 0,
      lastFrameFile: null,
      capturing: false,
      inFlightCapture: null,
      timer: null,
    };

    this._timelapse = session;

    const captureTick = () => {
      if (
        this._timelapse !== session ||
        !session.active ||
        session.stopping ||
        session.capturing
      ) {
        return;
      }

      session.capturing = true;
      session.inFlightCapture = (async () => {
        try {
          const frame = await this._grabFrame();
          if (!frame) {
            session.errors += 1;
            return;
          }
          // Check if stopped while awaiting frame grab
          if (this._timelapse !== session || session.stopping) {
            return;
          }

          const nextIndex = session.frames + 1;
          const fileName = `frame_${String(nextIndex).padStart(5, "0")}.jpg`;
          const frameAbsPath = path.join(session.absDir, fileName);

          await fs.promises.writeFile(frameAbsPath, frame);

          session.frames = nextIndex;
          session.lastFrameFile = this._toRelPath(frameAbsPath);

          this.emit("timelapse:frame", {
            dir: session.dir,
            frame: nextIndex,
            file: session.lastFrameFile,
            size: frame.length,
          });
          this._emitStatus();

          if (session.max_frames > 0 && session.frames >= session.max_frames) {
            // Auto-stop without deadlocking on our own inFlightCapture
            setImmediate(() => {
              if (this._timelapse === session && session.active && !session.stopping) {
                this.stopTimelapse().catch((err) => {
                  this.emit("timelapse:error", { error: err.message, dir: session.dir });
                });
              }
            });
          }
        } catch (err) {
          session.errors += 1;
          this.emit("timelapse:error", { error: err.message, dir: session.dir });
        } finally {
          session.capturing = false;
          session.inFlightCapture = null;
        }
      })();
    };

    session.timer = setInterval(captureTick, intervalMs);

    // Capture frame_00001.jpg immediately
    captureTick();

    const startResult = {
      ok: true,
      active: true,
      dir: relDir,
      full_dir: absDir,
      name: sessionName,
      interval_ms: intervalMs,
      max_frames: maxFrames,
      output_fps: outputFps,
      compile_mp4: compileMp4,
    };

    this.emit("timelapse:start", startResult);
    this._emitStatus();
    return startResult;
  }

  /**
   * Stop the active timelapse. If `compile_mp4 && frames >= 2 && hasFfmpeg`, runs FFmpeg
   * to compile the captured JPEGs into `timelapses/<sessionName>.mp4`.
   *
   * @returns {Promise<object>}
   */
  async stopTimelapse() {
    if (this._timelapseStopPromise) {
      return this._timelapseStopPromise;
    }

    const session = this._timelapse;
    if (!session || !session.active) {
      return {
        ok: false,
        error: "No active timelapse",
        dir: null,
        file: null,
        frames: 0,
        elapsed_s: 0,
        compiled: false,
        size: 0,
      };
    }

    this._timelapseStopPromise = (async () => {
      session.stopping = true;

      if (session.timer) {
        clearInterval(session.timer);
        session.timer = null;
      }

      // Wait for any in-flight frame write to complete before compiling
      if (session.inFlightCapture) {
        try {
          await session.inFlightCapture;
        } catch {
          // ignore
        }
      }

      let compiled = false;
      let mp4AbsPath = null;
      let mp4RelPath = null;
      let mp4Size = 0;
      let compileError = null;

      if (session.compile_mp4 && session.frames >= 2 && this.hasFfmpeg && this.ffmpegPath) {
        session.compiling = true;
        this._emitStatus();

        const timelapsesRoot = path.join(this.recordingsDir, "timelapses");
        const { absPath } = uniqueNameInDir(timelapsesRoot, session.sessionName, ".mp4");
        const compileRes = await this._compileTimelapseMp4(
          session.absDir,
          absPath,
          session.output_fps,
          session.frames
        );

        session.compiling = false;

        if (compileRes.ok) {
          compiled = true;
          mp4AbsPath = absPath;
          mp4RelPath = this._toRelPath(absPath);
          mp4Size = safeFileSize(absPath);
          session.file = mp4RelPath;
        } else {
          compileError = compileRes.error;
        }
      }

      session.active = false;
      session.stopping = false;
      if (this._timelapse === session) {
        this._timelapse = null;
      }

      const elapsed_s = Number(((Date.now() - session.startedAt) / 1000).toFixed(2));
      const result = {
        ok: true,
        dir: session.dir,
        full_dir: session.absDir,
        file: mp4RelPath,
        full_path: mp4AbsPath,
        frames: session.frames,
        errors: session.errors,
        elapsed_s,
        output_fps: session.output_fps,
        compiled,
        size: mp4Size,
      };

      if (compileError) {
        result.compile_error = compileError;
      }

      this._lastTimelapseSummary = result;
      this.emit("timelapse:stop", result);
      this._emitStatus();
      return result;
    })();

    try {
      return await this._timelapseStopPromise;
    } finally {
      this._timelapseStopPromise = null;
    }
  }

  /**
   * Compile sequential `frame_00001.jpg` ... `frame_NNNNN.jpg` into an H.264 MP4.
   *
   * @param {string} absDir
   * @param {string} absOutMp4
   * @param {number} outputFps
   * @param {number} frameCount
   * @returns {Promise<{ ok: boolean, error?: string }>}
   */
  _compileTimelapseMp4(absDir, absOutMp4, outputFps, frameCount) {
    return new Promise((resolve) => {
      const inputPattern = path.join(absDir, "frame_%05d.jpg");
      const args = [
        "-y",
        "-framerate",
        String(outputFps),
        "-start_number",
        "1",
        "-i",
        inputPattern,
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "20",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        absOutMp4,
      ];

      let proc;
      try {
        proc = spawn(this.ffmpegPath, args, {
          stdio: ["ignore", "ignore", "pipe"],
        });
      } catch (err) {
        resolve({ ok: false, error: `Failed to spawn ffmpeg for timelapse: ${err.message}` });
        return;
      }

      let stderrTail = "";
      let finished = false;
      const timeoutMs = Math.min(600000, Math.max(60000, frameCount * 500));

      const timer = setTimeout(() => {
        if (finished) return;
        try {
          proc.kill("SIGTERM");
        } catch {
          // ignore
        }
        setTimeout(() => {
          if (!finished) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
        }, FFMPEG_KILL_GRACE_MS);
      }, timeoutMs);

      proc.stderr.on("data", (chunk) => {
        stderrTail = appendTail(stderrTail, chunk);
      });

      const done = (ok, error = null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve(ok ? { ok: true } : { ok: false, error });
      };

      proc.once("error", (err) => {
        done(false, `FFmpeg spawn error: ${err.message}`);
      });

      proc.once("close", (code, signal) => {
        if (code === 0 && safeFileSize(absOutMp4) > 0) {
          done(true);
        } else {
          const detail = stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ");
          done(
            false,
            `FFmpeg timelapse compile failed (code=${code}, signal=${signal || "none"})${
              detail ? `: ${detail}` : ""
            }`
          );
        }
      });
    });
  }

  /**
   * Feed a JPEG frame buffer from the shared MJPEG fan-out proxy.
   * Respects target FPS pacing and ffmpeg.stdin / file-stream backpressure.
   *
   * @param {Buffer | Uint8Array} jpegBuffer
   * @returns {boolean} True if accepted/written to an active video recording
   */
  onFrame(jpegBuffer) {
    const buf = toValidJpegBuffer(jpegBuffer);
    if (!buf) return false;

    const now = Date.now();
    this._lastFrame = buf;
    this._lastFrameAt = now;

    const session = this._video;
    if (!session || !session.active || session.stopping || session.exited) {
      return false;
    }

    // Soft FPS cap with small jitter tolerance (5ms) so we don't halve the frame rate
    // when ESP32 streams close to the target FPS.
    if (session.minFrameIntervalMs > 0 && session.nextFrameAt > 0 && now < session.nextFrameAt - 5) {
      return false;
    }

    // Respect stdin / write-stream backpressure (drop frame instead of growing RAM unbounded)
    if (session.backpressure) {
      session.dropped += 1;
      return false;
    }

    const sink = session.proc ? session.proc.stdin : session.rawStream;
    if (!sink || sink.destroyed || sink.writableEnded || !sink.writable) {
      return false;
    }

    try {
      const ok = sink.write(buf);
      if (!ok) {
        session.backpressure = true;
      }
      session.frames += 1;
      session.bytesWritten += buf.length;
      if (session.minFrameIntervalMs > 0) {
        session.nextFrameAt = now + session.minFrameIntervalMs;
      }
      return true;
    } catch {
      session.dropped += 1;
      return false;
    }
  }

  /**
   * Return current status for both local video recording and timelapse.
   *
   * @returns {object}
   */
  getStatus() {
    const now = Date.now();
    const v = this._video;
    const t = this._timelapse;

    const video = v
      ? {
          active: v.active,
          stopping: v.stopping,
          file: v.file,
          name: v.name,
          format: v.format,
          frames: v.frames,
          dropped: v.dropped,
          bytes_written: v.bytesWritten,
          elapsed_s: Number(((now - v.startedAt) / 1000).toFixed(1)),
          fps: v.fps,
          quality: v.quality,
          max_duration_s: v.max_duration_s,
          started_at: v.startedAt,
        }
      : {
          active: false,
          stopping: false,
          file: this._lastVideoSummary?.file ?? null,
          name: this._lastVideoSummary?.name ?? null,
          format: this._lastVideoSummary?.format ?? null,
          frames: this._lastVideoSummary?.frames ?? 0,
          dropped: this._lastVideoSummary?.dropped ?? 0,
          bytes_written: 0,
          elapsed_s: this._lastVideoSummary?.elapsed_s ?? 0,
          fps: 0,
          quality: 0,
          max_duration_s: 0,
          started_at: null,
        };

    const timelapse = t
      ? {
          active: t.active,
          stopping: t.stopping,
          compiling: t.compiling,
          dir: t.dir,
          file: t.file,
          frames: t.frames,
          errors: t.errors,
          elapsed_s: Number(((now - t.startedAt) / 1000).toFixed(1)),
          interval_ms: t.interval_ms,
          max_frames: t.max_frames,
          output_fps: t.output_fps,
          compile_mp4: t.compile_mp4,
          last_frame_file: t.lastFrameFile,
          started_at: t.startedAt,
        }
      : {
          active: false,
          stopping: false,
          compiling: false,
          dir: this._lastTimelapseSummary?.dir ?? null,
          file: this._lastTimelapseSummary?.file ?? null,
          frames: this._lastTimelapseSummary?.frames ?? 0,
          errors: this._lastTimelapseSummary?.errors ?? 0,
          elapsed_s: this._lastTimelapseSummary?.elapsed_s ?? 0,
          interval_ms: 0,
          max_frames: 0,
          output_fps: 0,
          compile_mp4: false,
          last_frame_file: null,
          started_at: null,
        };

    return {
      ok: true,
      ffmpeg: this.hasFfmpeg,
      ffmpeg_version: this.ffmpegVersion,
      recordings_dir: this.recordingsDir,
      recording: Boolean(v?.active),
      timelapse_active: Boolean(t?.active),
      video,
      timelapse,
    };
  }

  /**
   * Gracefully stop any active video or timelapse recordings (e.g. on process SIGINT/SIGTERM).
   */
  async shutdown() {
    const tasks = [];
    if (this._video && this._video.active) {
      tasks.push(this.stopVideo().catch(() => {}));
    }
    if (this._timelapse && this._timelapse.active) {
      tasks.push(this.stopTimelapse().catch(() => {}));
    }
    await Promise.all(tasks);
  }
}

export default LocalRecorder;

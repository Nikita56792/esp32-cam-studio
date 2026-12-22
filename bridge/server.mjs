import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DiscoveryManager } from './discovery.mjs';
import { LocalRecorder } from './recorder.mjs';
import { LocalFinder } from './finder.mjs';
import { AudioRelay } from './audio_relay.mjs';
import { TunnelManager } from './tunnel.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================================
// Configuration & Identity Constants
// ============================================================================
const BRIDGE_VERSION = '2.0.0';
const BRIDGE_HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT || 8787);
const RECORDINGS_DIR = process.env.RECORDINGS_DIR
  ? path.resolve(process.env.RECORDINGS_DIR)
  : path.resolve(__dirname, '..', 'recordings');

const DEVICE_ID = 'ESP32CAM-7F9D5C';
const TARGET_MAC = '38:18:2B:7F:9D:5C';
const PAIR_TOKEN = 'esp32cam-7f9d5c-school-9a4e2c7b';
const MDNS_HOST = 'esp32cam-7f9d5c.local';
const UDP_BEACON_PORT = 4210;

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const CRLF = Buffer.from('\r\n');

const STREAM_STALL_TIMEOUT_MS = 3000;
const SNAPSHOT_CACHE_MAX_AGE_MS = 350;
const STATUS_CACHE_TTL_MS = 350;
const RESOLUTIONS_CACHE_TTL_MS = 30_000;
const EVENTS_INTERVAL_MS = 1500;
const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
const MAX_STREAM_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_CLIENT_BACKPRESSURE_BYTES = 64 * 1024; // Tight 64KB cap -> always drop old frames instead of building latency!

// Ensure local recordings folder structure exists
for (const sub of ['', 'photos', 'videos', 'timelapses']) {
  fs.mkdirSync(path.join(RECORDINGS_DIR, sub), { recursive: true });
}

// ============================================================================
// CORS & HTTP Utilities
// ============================================================================
const CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, X-Pair-Token, Range, Authorization, X-Requested-With, Cache-Control, Pragma',
  'Access-Control-Expose-Headers':
    'Content-Length, Content-Range, Content-Disposition, Accept-Ranges, ETag, Last-Modified, X-ESP-IP, X-ESP-Transport, X-Frame-Cache, X-Frame-Age-Ms, X-Bridge-Cache, X-Bridge-Cache-Age-Ms',
  'Access-Control-Allow-Private-Network': 'true',
  'Access-Control-Max-Age': '86400',
});

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

function getFallbackMacIp() {
  const nets = os.networkInterfaces();
  for (const name of ['en0', 'en1', 'en2']) {
    for (const addr of nets[name] || []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
  }
  for (const list of Object.values(nets)) {
    for (const addr of list || []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
  }
  return '127.0.0.1';
}

function applyCorsHeaders(res) {
  if (res.headersSent) return;
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    res.setHeader(k, v);
  }
}

function wrapResponseWithCors(res) {
  applyCorsHeaders(res);
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = function patchedWriteHead(statusCode, statusMessage, headers) {
    let hdrs = headers;
    let msg = statusMessage;
    if (typeof statusMessage === 'object' && statusMessage !== null) {
      hdrs = statusMessage;
      msg = undefined;
    }
    if (hdrs && !Array.isArray(hdrs)) {
      const merged = {};
      for (const [k, v] of Object.entries(hdrs)) {
        if (!k.toLowerCase().startsWith('access-control-')) {
          merged[k] = v;
        }
      }
      Object.assign(merged, CORS_HEADERS);
      return msg !== undefined
        ? origWriteHead(statusCode, msg, merged)
        : origWriteHead(statusCode, merged);
    }
    applyCorsHeaders(res);
    return msg !== undefined
      ? origWriteHead(statusCode, msg, hdrs)
      : hdrs !== undefined
        ? origWriteHead(statusCode, hdrs)
        : origWriteHead(statusCode);
  };
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readRawBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error(`Request body exceeds ${maxBytes} bytes`), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readRawBody(req, 2 * 1024 * 1024);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 });
  }
}

// ============================================================================
// Native RFC6455 WebSocket Server Implementation (Zero External Dependencies)
// ============================================================================
function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, data]);
}

class WsConnection {
  constructor(socket, head = Buffer.alloc(0)) {
    this.socket = socket;
    this.isOpen = true;
    this.rxBuf = Buffer.alloc(0);
    this.fragOpcode = null;
    this.fragChunks = [];
    this.onMessage = null;
    this.onClose = null;
    this.onError = null;

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15000);

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('end', () => this._handleClose());
    socket.on('error', (err) => {
      if (this.onError) this.onError(err);
      this._handleClose();
    });

    if (head && head.length > 0) {
      this._onData(head);
    }
  }

  sendText(text) {
    if (!this.isOpen || this.socket.destroyed || !this.socket.writable) return false;
    try {
      this.socket.write(encodeWsFrame(0x01, Buffer.from(String(text), 'utf8')));
      return true;
    } catch {
      this._handleClose();
      return false;
    }
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  sendBinary(buf) {
    if (!this.isOpen || this.socket.destroyed || !this.socket.writable) return false;
    try {
      this.socket.write(encodeWsFrame(0x02, buf));
      return true;
    } catch {
      this._handleClose();
      return false;
    }
  }

  sendPong(payload = Buffer.alloc(0)) {
    if (!this.isOpen || this.socket.destroyed || !this.socket.writable) return;
    try {
      this.socket.write(encodeWsFrame(0x0a, payload));
    } catch {
      this._handleClose();
    }
  }

  close(code = 1000, reason = '') {
    if (!this.isOpen) return;
    this.isOpen = false;
    if (!this.socket.destroyed && this.socket.writable) {
      const reasonBuf = Buffer.from(reason, 'utf8');
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      try {
        this.socket.end(encodeWsFrame(0x08, payload));
      } catch {
        this.socket.destroy();
      }
    }
  }

  _handleClose() {
    if (!this.isOpen) return;
    this.isOpen = false;
    if (this.onClose) {
      try {
        this.onClose();
      } catch {
        // ignore
      }
    }
  }

  _onData(chunk) {
    if (!this.isOpen) return;
    this.rxBuf = this.rxBuf.length ? Buffer.concat([this.rxBuf, chunk]) : chunk;

    while (this.rxBuf.length >= 2) {
      const b0 = this.rxBuf[0];
      const b1 = this.rxBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.rxBuf.length < 4) return;
        payloadLen = this.rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.rxBuf.length < 10) return;
        const bigLen = this.rxBuf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
          this.close(1009, 'Frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
        this.close(1009, 'Frame too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameLen = offset + maskLen + payloadLen;
      if (this.rxBuf.length < frameLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this.rxBuf.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.allocUnsafe(payloadLen);
      this.rxBuf.copy(payload, 0, offset, offset + payloadLen);
      if (masked && maskKey) {
        for (let i = 0; i < payloadLen; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      this.rxBuf = this.rxBuf.subarray(frameLen);

      // Control frames
      if (opcode === 0x08) {
        this.close(1000);
        return;
      }
      if (opcode === 0x09) {
        this.sendPong(payload);
        continue;
      }
      if (opcode === 0x0a) {
        continue;
      }

      // Data & continuation frames
      if (opcode === 0x01 || opcode === 0x02) {
        if (fin) {
          this._emitMessage(opcode, payload);
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
        }
      } else if (opcode === 0x00 && this.fragOpcode !== null) {
        this.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragChunks);
          const fullOpcode = this.fragOpcode;
          this.fragOpcode = null;
          this.fragChunks = [];
          this._emitMessage(fullOpcode, full);
        }
      }
    }
  }

  _emitMessage(opcode, data) {
    if (this.onMessage) {
      try {
        this.onMessage({ opcode, data });
      } catch (err) {
        console.error('[WS] Message handler error:', err.message);
      }
    }
  }
}

function upgradeWebSocket(req, socket, head) {
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  const key = req.headers['sec-websocket-key'];
  if (upgrade !== 'websocket' || !key) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = crypto
    .createHash('sha1')
    .update(String(key).trim() + WS_GUID)
    .digest('base64');

  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n');

  socket.write(responseHeaders);
  return new WsConnection(socket, head);
}

// ============================================================================
// Shared MJPEG Stream Fan-Out Hub
// ============================================================================
class MjpegStreamHub {
  constructor({ getEspIp, onFrameCallback }) {
    this.getEspIp = getEspIp;
    this.onFrameCallback = onFrameCallback;

    this.httpClients = new Set();
    this.internalSubscribers = new Set();

    this.latestJpegFrame = null;
    this.latestJpegAt = 0;

    this.upstreamReq = null;
    this.upstreamRes = null;
    this.upstreamIp = null;
    this.upstreamConnected = false;
    this.upstreamStartedAt = 0;
    this.lastFrameAt = 0;

    this.reconnectTimer = null;
    this.idleCloseTimer = null;
    this.reconnectAttempt = 0;
    this.frameTimestamps = [];
    this.totalFrames = 0;
    this.droppedFrames = 0;

    this.watchdog = setInterval(() => this._watchdogTick(), 500);
    this.watchdog.unref?.();
  }

  get subscriberCount() {
    return this.httpClients.size + this.internalSubscribers.size;
  }

  getLatestFrame(maxAgeMs = SNAPSHOT_CACHE_MAX_AGE_MS) {
    if (!this.latestJpegFrame) return null;
    const age = Date.now() - this.latestJpegAt;
    if (age <= maxAgeMs) {
      return { frame: this.latestJpegFrame, ageMs: age };
    }
    return null;
  }

  cacheExternalFrame(jpegBuf) {
    if (Buffer.isBuffer(jpegBuf) && jpegBuf.length > 4) {
      this.latestJpegFrame = jpegBuf;
      this.latestJpegAt = Date.now();
    }
  }

  addHttpClient(req, res) {
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    res.writeHead(200, {
      ...CORS_HEADERS,
      'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
      'Cache-Control': 'no-store, no-cache, must-revalidate, pre-check=0, post-check=0, max-age=0',
      Pragma: 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    this.httpClients.add(res);

    const cleanup = () => {
      if (this.httpClients.delete(res)) {
        this._checkIdle();
      }
    };
    req.on('close', cleanup);
    req.on('aborted', cleanup);
    res.on('close', cleanup);
    res.on('finish', cleanup);
    res.on('error', cleanup);

    // Immediately deliver cached recent frame for instant first paint
    const cached = this.getLatestFrame(2000);
    if (cached) {
      this._writePacketToClient(res, this._buildMjpegPacket(cached.frame));
    }

    this._cancelIdleClose();
    this.ensureUpstream();
  }

  addInternalSubscriber(token) {
    this.internalSubscribers.add(token);
    this._cancelIdleClose();
    this.ensureUpstream();
  }

  removeInternalSubscriber(token) {
    this.internalSubscribers.delete(token);
    this._checkIdle();
  }

  onEspIpChanged(newIp) {
    if (newIp && this.upstreamReq && this.upstreamIp && this.upstreamIp !== newIp) {
      console.log(`[StreamHub] ESP IP changed (${this.upstreamIp} -> ${newIp}), reconnecting upstream`);
      this._destroyUpstream();
      if (this.subscriberCount > 0) {
        this.ensureUpstream();
      }
    } else if (newIp && this.subscriberCount > 0 && !this.upstreamReq) {
      this._clearReconnectTimer();
      this.ensureUpstream();
    }
  }

  ensureUpstream() {
    if (this.subscriberCount === 0) return;

    // If ESP32 is connected via WSS Reverse-Tunnel (bypasses School AP Isolation!),
    // request live JPEG frames directly over the tunnel instead of direct LAN port 81.
    if (this.isTunnelActive && this.isTunnelActive()) {
      this._clearReconnectTimer();
      const refTime = Math.max(this.lastFrameAt, this.upstreamStartedAt);
      const alreadyTunnelStreaming =
        this.upstreamConnected &&
        this.upstreamIp === 'wss-tunnel' &&
        refTime > 0 &&
        Date.now() - refTime < 2000;
      if (this.upstreamReq) {
        this._destroyUpstream();
      }
      this.upstreamConnected = true;
      this.upstreamIp = 'wss-tunnel';
      if (!alreadyTunnelStreaming) {
        this.upstreamStartedAt = Date.now();
        this.setTunnelStreamWanted?.(true);
      }
      return;
    }

    const espIp = this.getEspIp();
    if (!espIp) {
      this._scheduleReconnect(1000);
      return;
    }

    if (this.upstreamReq) {
      if (this.upstreamIp === espIp) return;
      this._destroyUpstream();
    }

    this._clearReconnectTimer();
    this.upstreamIp = espIp;
    this.upstreamStartedAt = Date.now();
    this.upstreamConnected = false;

    const req = http.request(
      {
        host: espIp,
        port: 81,
        path: '/stream',
        method: 'GET',
        headers: {
          Host: `${espIp}:81`,
          Connection: 'keep-alive',
          'User-Agent': `esp32-cam-bridge/${BRIDGE_VERSION}`,
        },
      },
      (upRes) => {
        if (this.upstreamReq !== req) {
          upRes.resume();
          return;
        }
        if (upRes.statusCode !== 200) {
          console.warn(`[StreamHub] Upstream returned HTTP ${upRes.statusCode}`);
          upRes.resume();
          this._handleUpstreamDrop(req);
          return;
        }

        this.upstreamRes = upRes;
        this.upstreamConnected = true;
        this.lastFrameAt = Date.now();
        let rxBuf = Buffer.alloc(0);

        upRes.on('data', (chunk) => {
          if (this.upstreamReq !== req) return;
          rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;

          while (rxBuf.length >= 4) {
            const soi = rxBuf.indexOf(JPEG_SOI);
            if (soi === -1) {
              // Preserve trailing 0xFF in case SOI spans TCP chunk boundary
              rxBuf = rxBuf[rxBuf.length - 1] === 0xff ? rxBuf.subarray(rxBuf.length - 1) : Buffer.alloc(0);
              break;
            }
            if (soi > 0) {
              rxBuf = rxBuf.subarray(soi);
            }
            const eoi = rxBuf.indexOf(JPEG_EOI, 2);
            if (eoi === -1) {
              if (rxBuf.length > MAX_STREAM_BUFFER_BYTES) {
                rxBuf = Buffer.alloc(0);
              }
              break;
            }

            const frame = Buffer.from(rxBuf.subarray(0, eoi + 2));
            rxBuf = rxBuf.subarray(eoi + 2);
            this._dispatchFrame(frame);
          }
        });

        upRes.on('end', () => this._handleUpstreamDrop(req));
        upRes.on('close', () => this._handleUpstreamDrop(req));
        upRes.on('error', () => this._handleUpstreamDrop(req));
      }
    );

    this.upstreamReq = req;
    req.setTimeout(STREAM_STALL_TIMEOUT_MS + 1000, () => {
      if (this.upstreamReq === req) {
        req.destroy(new Error('Upstream stream socket timeout'));
      }
    });
    req.on('error', (err) => {
      if (this.upstreamReq === req) {
        console.warn(`[StreamHub] Upstream error (${espIp}:81/stream): ${err.message}`);
        this._handleUpstreamDrop(req);
      }
    });
    req.end();
  }

  _buildMjpegPacket(jpeg) {
    const partHeader = Buffer.from(
      `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`
    );
    return Buffer.concat([partHeader, jpeg, CRLF]);
  }

  _dispatchFrame(jpeg) {
    const now = Date.now();
    this.latestJpegFrame = jpeg;
    this.latestJpegAt = now;
    this.lastFrameAt = now;
    this.reconnectAttempt = 0;
    this.totalFrames++;

    this.frameTimestamps.push(now);
    const cutoff = now - 2000;
    while (this.frameTimestamps.length && this.frameTimestamps[0] < cutoff) {
      this.frameTimestamps.shift();
    }

    if (this.httpClients.size > 0) {
      const packet = this._buildMjpegPacket(jpeg);
      for (const res of this.httpClients) {
        this._writePacketToClient(res, packet);
      }
    }

    if (this.onFrameCallback) {
      try {
        this.onFrameCallback(jpeg);
      } catch (err) {
        console.error('[StreamHub] onFrame callback error:', err.message);
      }
    }
  }

  _writePacketToClient(res, packet) {
    if (res.destroyed || res.writableEnded || !res.writable || res.socket?.destroyed) {
      if (this.httpClients.delete(res)) {
        this._checkIdle();
      }
      return;
    }
    // Check both OutgoingMessage and underlying TCP socket queue so a slow/backgrounded
    // browser tab drops old frames instead of accumulating heap memory or blocking fast tabs.
    const bufferedBytes = (res.writableLength || 0) + (res.socket?.writableLength || 0);
    if (bufferedBytes > MAX_CLIENT_BACKPRESSURE_BYTES) {
      this.droppedFrames++;
      return;
    }
    try {
      res.write(packet);
    } catch {
      if (this.httpClients.delete(res)) {
        this._checkIdle();
      }
      try {
        res.destroy();
      } catch {
        // ignore
      }
    }
  }

  _handleUpstreamDrop(req) {
    if (this.upstreamReq !== req) return;
    this._destroyUpstream();
    // Never close downstream browser tabs on upstream drop — auto-reconnect cleanly
    if (this.subscriberCount > 0) {
      const delay = Math.min(3000, 400 * Math.pow(1.6, Math.min(this.reconnectAttempt, 6)));
      this.reconnectAttempt++;
      this._scheduleReconnect(Math.round(delay));
    }
  }

  _destroyUpstream() {
    this.upstreamConnected = false;
    const req = this.upstreamReq;
    const res = this.upstreamRes;
    this.upstreamReq = null;
    this.upstreamRes = null;
    this.upstreamIp = null;
    if (res) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    }
    if (req) {
      try {
        req.destroy();
      } catch {
        // ignore
      }
    }
  }

  _scheduleReconnect(delayMs) {
    if (this.reconnectTimer || this.subscriberCount === 0) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.subscriberCount > 0) {
        this.ensureUpstream();
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  _clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _checkIdle() {
    if (this.subscriberCount > 0) return;
    if (this.idleCloseTimer) return;
    // Brief grace period so page refreshes reuse the single upstream stream
    this.idleCloseTimer = setTimeout(() => {
      this.idleCloseTimer = null;
      if (this.subscriberCount === 0) {
        this._clearReconnectTimer();
        this._destroyUpstream();
        this.setTunnelStreamWanted?.(false);
      }
    }, 1500);
    this.idleCloseTimer.unref?.();
  }

  _cancelIdleClose() {
    if (this.idleCloseTimer) {
      clearTimeout(this.idleCloseTimer);
      this.idleCloseTimer = null;
    }
  }

  _watchdogTick() {
    if (this.subscriberCount === 0) return;
    const now = Date.now();
    // Self-heal tunnel stream: if viewers are connected but no frame arrived for >2.5s, re-request stream!
    if (this.isTunnelActive && this.isTunnelActive()) {
      const refTime = Math.max(this.lastFrameAt, this.upstreamStartedAt);
      if (now - refTime > 2500) {
        this.upstreamStartedAt = now;
        this.setTunnelStreamWanted?.(true, true);
      }
      return;
    }
    if (this.upstreamReq) {
      const refTime = Math.max(this.lastFrameAt, this.upstreamStartedAt);
      if (now - refTime > STREAM_STALL_TIMEOUT_MS) {
        console.warn(`[StreamHub] Upstream stream stalled >${STREAM_STALL_TIMEOUT_MS}ms, reconnecting...`);
        const staleReq = this.upstreamReq;
        this._handleUpstreamDrop(staleReq);
      }
    } else if (!this.reconnectTimer) {
      this.ensureUpstream();
    }
  }

  getStats() {
    const now = Date.now();
    const cutoff = now - 2000;
    while (this.frameTimestamps.length && this.frameTimestamps[0] < cutoff) {
      this.frameTimestamps.shift();
    }
    const fps = Number((this.frameTimestamps.length / 2).toFixed(1));
    return {
      upstream_connected: this.upstreamConnected,
      upstream_ip: this.upstreamIp,
      http_clients: this.httpClients.size,
      internal_subscribers: this.internalSubscribers.size,
      subscribers: this.subscriberCount,
      fps,
      total_frames: this.totalFrames,
      dropped_frames: this.droppedFrames,
      last_frame_age_ms: this.latestJpegAt ? now - this.latestJpegAt : null,
      last_frame_bytes: this.latestJpegFrame ? this.latestJpegFrame.length : 0,
    };
  }

  shutdown() {
    clearInterval(this.watchdog);
    this._clearReconnectTimer();
    this._cancelIdleClose();
    this._destroyUpstream();
    for (const res of this.httpClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.httpClients.clear();
    this.internalSubscribers.clear();
  }
}

// ============================================================================
// Core Services Initialization
// ============================================================================
const eventClients = new Set();
const audioClients = new Set();
let lastEspTelemetry = null;
let telemetryFetchInFlight = false;
let lastKnownEspIp = null;

const discovery = new DiscoveryManager({
  deviceId: DEVICE_ID,
  targetMac: TARGET_MAC,
  pairToken: PAIR_TOKEN,
  udpPort: UDP_BEACON_PORT,
  mdnsHost: MDNS_HOST,
  bridgePort: BRIDGE_PORT,
});

const audioRelay = new AudioRelay({
  wsPort: 81,
  httpPort: 80,
  wsPath: '/ws/audio',
});

const finder = new LocalFinder(RECORDINGS_DIR);

const tunnel = new TunnelManager({
  bridgePort: BRIDGE_PORT,
  deviceId: DEVICE_ID,
  targetMac: TARGET_MAC,
  pairToken: PAIR_TOKEN,
});

function isDirectLanConnected() {
  const s = discovery.getState();
  return Boolean(s.connected && s.ip);
}

function getEspState() {
  const s = discovery.getState();
  if (s.connected && s.ip) {
    return {
      ...s,
      connected: true,
      ip: s.ip,
      mac: s.mac || TARGET_MAC,
      device_id: s.device_id || DEVICE_ID,
      method: s.method || 'lan',
      last_seen_ms: s.last_seen_ms ?? null,
      rssi: s.rssi ?? null,
      tunnel_url: tunnel.tunnelUrl,
    };
  }
  if (tunnel.isEspConnected()) {
    return {
      ...s,
      ...tunnel.getEspState(),
      mac_ip: getMacIp(),
    };
  }
  return {
    ...s,
    connected: false,
    ip: s.ip || null,
    mac: s.mac || TARGET_MAC,
    device_id: s.device_id || DEVICE_ID,
    method: s.method || null,
    last_seen_ms: s.last_seen_ms ?? null,
    rssi: s.rssi ?? null,
    tunnel_url: tunnel.tunnelUrl,
  };
}

function getEspIp() {
  return discovery.getState().ip || (tunnel.isEspConnected() ? tunnel.espInfo.ip : null);
}

function getMacIp() {
  return discovery.getMacIp?.() || getFallbackMacIp();
}

async function fetchSnapshotFromEsp(timeoutMs = 8000) {
  if (!isDirectLanConnected() && tunnel.isEspConnected()) {
    const resp = await tunnel.proxyHttp('GET', '/api/snapshot', '', { timeoutMs });
    if (resp.statusCode !== 200 || !resp.body || resp.body.length < 4) {
      throw Object.assign(new Error(`ESP32 tunnel snapshot failed (HTTP ${resp.statusCode})`), {
        statusCode: 502,
      });
    }
    streamHub.cacheExternalFrame(resp.body);
    return resp.body;
  }
  return new Promise((resolve, reject) => {
    const espIp = discovery.getState().ip;
    if (!espIp) {
      reject(Object.assign(new Error('ESP32-CAM not connected'), { statusCode: 503 }));
      return;
    }
    const req = http.request(
      {
        host: espIp,
        port: 81,
        path: '/jpg',
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          Host: `${espIp}:81`,
          Connection: 'close',
        },
      },
      (upRes) => {
        const chunks = [];
        upRes.on('data', (c) => chunks.push(c));
        upRes.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (upRes.statusCode !== 200 || buf.length < 4) {
            reject(
              Object.assign(
                new Error(`ESP32 snapshot failed (HTTP ${upRes.statusCode})`),
                { statusCode: 502 }
              )
            );
            return;
          }
          streamHub.cacheExternalFrame(buf);
          resolve(buf);
        });
        upRes.on('error', reject);
      }
    );
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('ESP32 snapshot timeout'), { statusCode: 504 }));
    });
    req.on('error', (err) => reject(Object.assign(err, { statusCode: err.statusCode || 502 })));
    req.end();
  });
}

async function getFreshJpegFrame() {
  const cached = streamHub.getLatestFrame(SNAPSHOT_CACHE_MAX_AGE_MS);
  if (cached) return cached.frame;
  return fetchSnapshotFromEsp(8000);
}

let streamHub;

// Pass subscribe/unsubscribe hooks that keep the single upstream fan-out alive
// while MjpegStreamHub delivers every frame exactly once to recorder.onFrame(jpeg).
const recorder = new LocalRecorder(
  RECORDINGS_DIR,
  getFreshJpegFrame,
  (token) => {
    const key = token || 'recorder';
    streamHub.addInternalSubscriber(key);
    return () => streamHub.removeInternalSubscriber(key);
  },
  (token) => {
    streamHub.removeInternalSubscriber(token || 'recorder');
  }
);

streamHub = new MjpegStreamHub({
  getEspIp: () => discovery.getState().ip || null,
  onFrameCallback: (jpeg) => {
    recorder.onFrame(jpeg);
  },
});
streamHub.isTunnelActive = () => !isDirectLanConnected() && tunnel.isEspConnected();
streamHub.setTunnelStreamWanted = (wanted, forceSend = false) =>
  tunnel.setStreamWanted(wanted, forceSend);

// ============================================================================
// Short-TTL Coalescing Cache for High-Frequency ESP32 GET Endpoints
//   - GET /esp/api/status             (350ms TTL + in-flight coalescing)
//   - GET /esp/api/camera/resolutions (30s TTL   + in-flight coalescing)
//   - Immediately invalidated on any mutating /esp/api/* request (POST/PUT/PATCH/DELETE)
// ============================================================================
class EspReadCache {
  constructor() {
    this.entries = new Map();
  }

  _getEntry(key, ttlMs) {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        ttlMs,
        value: null,
        fetchedAt: 0,
        inFlight: null,
        generation: 0,
        hits: 0,
        coalesced: 0,
        misses: 0,
      };
      this.entries.set(key, entry);
    } else {
      entry.ttlMs = ttlMs;
    }
    return entry;
  }

  invalidate(key) {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.generation++;
    entry.value = null;
    entry.fetchedAt = 0;
    entry.inFlight = null;
  }

  invalidateAll() {
    for (const key of this.entries.keys()) {
      this.invalidate(key);
    }
  }

  async getOrFetch(key, ttlMs, fetcher) {
    const entry = this._getEntry(key, ttlMs);
    const now = Date.now();

    if (entry.value && now - entry.fetchedAt < entry.ttlMs) {
      entry.hits++;
      return {
        ...entry.value,
        cacheState: 'hit',
        ageMs: now - entry.fetchedAt,
      };
    }

    if (entry.inFlight) {
      entry.coalesced++;
      const shared = await entry.inFlight;
      return {
        ...shared,
        cacheState: 'coalesced',
        ageMs: 0,
      };
    }

    entry.misses++;
    const gen = entry.generation;
    const promise = (async () => {
      try {
        const result = await fetcher();
        if (result && result.statusCode === 200 && result.body && entry.generation === gen) {
          entry.value = result;
          entry.fetchedAt = Date.now();
        }
        return result;
      } finally {
        if (entry.inFlight === promise) {
          entry.inFlight = null;
        }
      }
    })();

    entry.inFlight = promise;
    const result = await promise;
    return {
      ...result,
      cacheState: 'miss',
      ageMs: 0,
    };
  }

  getStats() {
    const now = Date.now();
    const out = {};
    for (const [key, e] of this.entries.entries()) {
      out[key] = {
        ttl_ms: e.ttlMs,
        cached: Boolean(e.value && now - e.fetchedAt < e.ttlMs),
        age_ms: e.value ? now - e.fetchedAt : null,
        in_flight: Boolean(e.inFlight),
        hits: e.hits,
        coalesced: e.coalesced,
        misses: e.misses,
      };
    }
    return out;
  }
}

const espReadCache = new EspReadCache();

tunnel.on('frame', (jpeg) => {
  streamHub.upstreamConnected = true;
  streamHub.upstreamIp = 'wss-tunnel';
  streamHub._dispatchFrame(jpeg);
});

tunnel.on('status', () => {
  if (tunnel.isEspConnected()) {
    syncEspTarget(getEspIp());
    if (streamHub.subscriberCount > 0 && !isDirectLanConnected()) {
      tunnel.setStreamWanted(true);
    }
  } else {
    espReadCache.invalidateAll();
    if (!isDirectLanConnected()) {
      lastEspTelemetry = null;
      if (streamHub.upstreamIp === 'wss-tunnel') {
        streamHub.upstreamConnected = false;
      }
    }
  }
  broadcastEventsSnapshot();
});

function syncEspTarget(ip) {
  if (ip === lastKnownEspIp) return;
  const prevIp = lastKnownEspIp;
  lastKnownEspIp = ip;
  if (prevIp !== null) {
    espReadCache.invalidateAll();
  }
  audioRelay.setEspIp(ip);
  streamHub.onEspIpChanged(ip);
}

for (const evt of ['status', 'connected', 'disconnected', 'found', 'lost', 'change']) {
  discovery.on(evt, () => {
    if (evt === 'disconnected' || evt === 'lost') {
      espReadCache.invalidateAll();
    }
    syncEspTarget(getEspIp());
    broadcastEventsSnapshot();
  });
}

recorder.on('status', () => {
  broadcastEventsSnapshot();
});

function fetchEspGetBuffered(apiPath, timeoutMs = 8000) {
  if (!isDirectLanConnected() && tunnel.isEspConnected()) {
    return tunnel.proxyHttp('GET', apiPath, '', { timeoutMs }).then((resp) => ({
      statusCode: resp.statusCode || 200,
      contentType: resp.contentType || 'application/json; charset=utf-8',
      body: Buffer.isBuffer(resp.body) ? resp.body : Buffer.from(resp.body || ''),
      transport: 'wss-tunnel',
      espIp: tunnel.espInfo.ip || null,
    }));
  }

  return new Promise((resolve, reject) => {
    const espIp = discovery.getState().ip;
    if (!espIp) {
      reject(
        Object.assign(
          new Error('ESP32-CAM not discovered yet. Trigger POST /bridge/discover or POST /bridge/set-ip.'),
          { statusCode: 503 }
        )
      );
      return;
    }

    const req = http.request(
      {
        host: espIp,
        port: 80,
        path: apiPath,
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          Host: espIp,
          'X-Pair-Token': PAIR_TOKEN,
          Connection: 'close',
        },
      },
      (upRes) => {
        const chunks = [];
        upRes.on('data', (c) => chunks.push(c));
        upRes.on('end', () => {
          resolve({
            statusCode: upRes.statusCode || 502,
            contentType: upRes.headers['content-type'] || 'application/json; charset=utf-8',
            body: Buffer.concat(chunks),
            transport: 'lan',
            espIp,
          });
        });
        upRes.on('error', (err) => reject(Object.assign(err, { statusCode: 502 })));
      }
    );

    req.on('timeout', () => {
      req.destroy(
        Object.assign(new Error(`ESP32 request timed out after ${timeoutMs}ms`), { statusCode: 504 })
      );
    });
    req.on('error', (err) => reject(Object.assign(err, { statusCode: err.statusCode || 502 })));
    req.end();
  });
}

async function fetchEspStatusCoalesced(timeoutMs = 8000) {
  const result = await espReadCache.getOrFetch('/api/status', STATUS_CACHE_TTL_MS, async () => {
    const resp = await fetchEspGetBuffered('/api/status', timeoutMs);
    if (resp.statusCode === 200 && resp.body?.length) {
      try {
        lastEspTelemetry = JSON.parse(resp.body.toString('utf8'));
      } catch {
        // ignore malformed JSON
      }
    }
    return resp;
  });
  return result;
}

async function fetchEspResolutionsCoalesced(timeoutMs = 8000) {
  return espReadCache.getOrFetch('/api/camera/resolutions', RESOLUTIONS_CACHE_TTL_MS, () =>
    fetchEspGetBuffered('/api/camera/resolutions', timeoutMs)
  );
}

function sendCachedEspResponse(res, result) {
  if (res.writableEnded || res.destroyed) return;
  const headers = {
    ...CORS_HEADERS,
    'Content-Type': result.contentType || 'application/json; charset=utf-8',
    'Content-Length': result.body.length,
    'Cache-Control': 'no-store',
    'X-ESP-Transport': result.transport,
    'X-Bridge-Cache': result.cacheState,
    'X-Bridge-Cache-Age-Ms': String(result.ageMs),
  };
  if (result.espIp) {
    headers['X-ESP-IP'] = result.espIp;
  }
  res.writeHead(result.statusCode, headers);
  res.end(result.body);
}

// ============================================================================
// Telemetry & /ws/events Broadcaster (1.5s)
// ============================================================================
function pollEspTelemetry() {
  if (telemetryFetchInFlight) return;
  if (!isDirectLanConnected() && !tunnel.isEspConnected()) {
    lastEspTelemetry = null;
    return;
  }
  telemetryFetchInFlight = true;
  fetchEspStatusCoalesced(4000)
    .catch(() => {})
    .finally(() => {
      telemetryFetchInFlight = false;
    });
}

function buildEventsPayload() {
  const esp = getEspState();
  syncEspTarget(esp.ip);
  const recordingStatus = recorder.getStatus();

  return {
    type: 'events',
    ts: Date.now(),
    bridge: {
      ok: true,
      bridge_version: BRIDGE_VERSION,
      mac_ip: getMacIp(),
      host: BRIDGE_HOST,
      port: BRIDGE_PORT,
      uptime_s: Math.floor(process.uptime()),
      ffmpeg: Boolean(recorder.ffmpegAvailable),
      recordings_dir: RECORDINGS_DIR,
      ws_clients: {
        events: eventClients.size,
        audio: audioClients.size,
      },
    },
    esp,
    discovery: esp,
    recording: recordingStatus,
    local_record: recordingStatus,
    stream: streamHub.getStats(),
    audio: audioRelay.getStatus(),
    telemetry: lastEspTelemetry,
    esp_status: lastEspTelemetry,
  };
}

function broadcastEventsSnapshot() {
  if (eventClients.size === 0) return;
  const serialized = JSON.stringify(buildEventsPayload());
  for (const ws of eventClients) {
    if (!ws.sendText(serialized)) {
      eventClients.delete(ws);
    }
  }
}

const eventsInterval = setInterval(() => {
  if (eventClients.size === 0) return;
  pollEspTelemetry();
  broadcastEventsSnapshot();
}, EVENTS_INTERVAL_MS);
eventsInterval.unref?.();

// ============================================================================
// Transparent Reverse Proxy: ALL /esp/* -> http://<esp-ip>:80/*
// ============================================================================
async function proxyToEsp(req, res, targetPathAndQuery) {
  const targetPath = targetPathAndQuery.startsWith('/') ? targetPathAndQuery : `/${targetPathAndQuery}`;
  const qIdx = targetPath.indexOf('?');
  const targetPathname = qIdx === -1 ? targetPath : targetPath.slice(0, qIdx);

  // Invalidate status cache immediately on any mutating /esp/api/* request
  const isApiMutation =
    targetPathname.startsWith('/api/') &&
    req.method !== 'GET' &&
    req.method !== 'HEAD' &&
    req.method !== 'OPTIONS';
  if (isApiMutation) {
    espReadCache.invalidate('/api/status');
    if (targetPathname.startsWith('/api/system/reboot')) {
      espReadCache.invalidate('/api/camera/resolutions');
    }
  }

  // Coalesced short-TTL read caches for high-fanout multi-tab GET endpoints
  if (req.method === 'GET' && targetPathname === '/api/status') {
    try {
      const result = await fetchEspStatusCoalesced(10_000);
      sendCachedEspResponse(res, result);
    } catch (err) {
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, Number(err?.statusCode) || 502, {
          ok: false,
          error: err?.message || 'ESP32 status proxy error',
          device_id: DEVICE_ID,
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
    return;
  }

  if (req.method === 'GET' && targetPathname === '/api/camera/resolutions') {
    try {
      const result = await fetchEspResolutionsCoalesced(10_000);
      sendCachedEspResponse(res, result);
    } catch (err) {
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, Number(err?.statusCode) || 502, {
          ok: false,
          error: err?.message || 'ESP32 resolutions proxy error',
          device_id: DEVICE_ID,
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
    return;
  }

  const isLongOp =
    targetPath.startsWith('/api/sd/format') ||
    targetPath.startsWith('/api/sd/download') ||
    targetPath.startsWith('/api/record/');
  const timeoutMs = isLongOp ? 60_000 : 20_000;

  if (!isDirectLanConnected() && tunnel.isEspConnected()) {
    try {
      const rawBody = req.method === 'GET' || req.method === 'HEAD'
        ? Buffer.alloc(0)
        : await readRawBody(req, 512 * 1024);
      await tunnel.proxyHttp(req.method, targetPath, rawBody.toString('utf8'), {
        timeoutMs,
        res,
        corsHeaders: CORS_HEADERS,
      });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, Number(err?.statusCode) || 502, {
          ok: false,
          error: err?.message || 'ESP32 tunnel proxy error',
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      if (isApiMutation) {
        espReadCache.invalidate('/api/status');
      }
    }
    return;
  }

  const espIp = discovery.getState().ip;
  if (!espIp) {
    sendJson(res, 503, {
      ok: false,
      error: 'ESP32-CAM not discovered yet. Trigger POST /bridge/discover or POST /bridge/set-ip.',
      device_id: DEVICE_ID,
    });
    return;
  }

  const outHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lk) || lk === 'host') continue;
    outHeaders[k] = v;
  }
  outHeaders.host = espIp;
  if (!outHeaders['x-pair-token'] && !outHeaders['X-Pair-Token']) {
    outHeaders['x-pair-token'] = PAIR_TOKEN;
  }

  const proxyReq = http.request(
    {
      host: espIp,
      port: 80,
      path: targetPath,
      method: req.method,
      headers: outHeaders,
      timeout: timeoutMs,
    },
    (proxyRes) => {
      const respHeaders = {};
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        const lk = k.toLowerCase();
        if (
          HOP_BY_HOP_HEADERS.has(lk) ||
          lk.startsWith('access-control-') ||
          lk === 'cache-control' ||
          lk === 'pragma' ||
          lk === 'expires'
        ) {
          continue;
        }
        respHeaders[k] = v;
      }
      Object.assign(respHeaders, CORS_HEADERS, {
        'Cache-Control': 'no-store',
        'X-ESP-IP': espIp,
        'X-ESP-Transport': 'lan',
      });

      res.writeHead(proxyRes.statusCode || 502, respHeaders);
      proxyRes.pipe(res);

      if (isApiMutation) {
        proxyRes.on('end', () => espReadCache.invalidate('/api/status'));
      }

      proxyRes.on('error', (err) => {
        if (isApiMutation) espReadCache.invalidate('/api/status');
        console.warn(`[Proxy] Upstream response error (${targetPath}): ${err.message}`);
        if (!res.writableEnded) res.destroy();
      });
    }
  );

  proxyReq.on('timeout', () => {
    proxyReq.destroy(
      Object.assign(new Error(`ESP32 request timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' })
    );
  });

  proxyReq.on('error', (err) => {
    if (isApiMutation) espReadCache.invalidate('/api/status');
    const status = err.code === 'ETIMEDOUT' ? 504 : 502;
    if (!res.headersSent) {
      sendJson(res, status, {
        ok: false,
        error: `ESP32 proxy error (${espIp}${targetPath}): ${err.message}`,
        esp_ip: espIp,
      });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });

  req.on('aborted', () => {
    proxyReq.destroy();
  });

  req.pipe(proxyReq);
}

// ============================================================================
// /local/* Route Delegation (LocalRecorder & LocalFinder)
// ============================================================================
async function handleLocalRecordRoutes(req, res, url) {
  const { pathname } = url;
  const method = req.method;

  if (method === 'GET' && pathname === '/local/record/status') {
    sendJson(res, 200, { ok: true, ...recorder.getStatus() });
    return true;
  }

  if (method === 'POST' && pathname === '/local/record/photo') {
    const body = await readJsonBody(req);
    const result = await recorder.capturePhoto(body);
    broadcastEventsSnapshot();
    sendJson(res, result?.ok === false ? 400 : 200, result);
    return true;
  }

  if (method === 'POST' && pathname === '/local/record/video/start') {
    const body = await readJsonBody(req);
    const result = await recorder.startVideo(body);
    broadcastEventsSnapshot();
    sendJson(res, result?.ok === false ? 400 : 200, result);
    return true;
  }

  if (method === 'POST' && pathname === '/local/record/video/stop') {
    const result = await recorder.stopVideo();
    broadcastEventsSnapshot();
    sendJson(res, result?.ok === false ? 400 : 200, result);
    return true;
  }

  if (method === 'POST' && pathname === '/local/record/timelapse/start') {
    const body = await readJsonBody(req);
    const result = await recorder.startTimelapse(body);
    broadcastEventsSnapshot();
    sendJson(res, result?.ok === false ? 400 : 200, result);
    return true;
  }

  if (method === 'POST' && pathname === '/local/record/timelapse/stop') {
    const result = await recorder.stopTimelapse();
    broadcastEventsSnapshot();
    sendJson(res, result?.ok === false ? 400 : 200, result);
    return true;
  }

  return false;
}

async function handleLocalFinderRoutes(req, res, url) {
  const { pathname, searchParams } = url;
  const method = req.method;

  if (method === 'GET' && pathname === '/local/finder') {
    const relPath = searchParams.get('path') || '/';
    const result = await finder.list(relPath);
    sendJson(res, 200, result);
    return true;
  }

  if ((method === 'GET' || method === 'HEAD') && pathname === '/local/file') {
    const relPath = searchParams.get('path') || '';
    const forceDownload =
      searchParams.get('download') === '1' || searchParams.get('download') === 'true';
    await finder.serveFile(req, res, relPath, forceDownload);
    return true;
  }

  if (method === 'DELETE' && pathname === '/local/file') {
    const relPath = searchParams.get('path') || '';
    const result = await finder.deletePath(relPath);
    sendJson(res, 200, result);
    return true;
  }

  if (method === 'POST' && pathname === '/local/mkdir') {
    const body = await readJsonBody(req);
    const result = await finder.mkdir(body.path);
    sendJson(res, 200, result);
    return true;
  }

  if (method === 'POST' && pathname === '/local/rename') {
    const body = await readJsonBody(req);
    const result = await finder.rename(body.from, body.to);
    sendJson(res, 200, result);
    return true;
  }

  if (method === 'POST' && pathname === '/local/reveal') {
    const body = await readJsonBody(req);
    const result = await finder.revealInMacFinder(body.path || '/');
    sendJson(res, 200, result);
    return true;
  }

  if (method === 'POST' && pathname === '/local/upload') {
    const relPath = searchParams.get('path') || '';
    const result = await finder.saveUpload(req, relPath);
    sendJson(res, 200, result);
    return true;
  }

  if (method === 'POST' && pathname === '/local/sync-from-sd') {
    const body = await readJsonBody(req);
    const sdPath = String(body.sd_path || '');
    const localFolder = String(body.local_folder || '/');
    if (!isDirectLanConnected() && tunnel.isEspConnected()) {
      const dl = await tunnel.proxyHttp(
        'GET',
        `/api/sd/download?path=${encodeURIComponent(sdPath)}`,
        '',
        { timeoutMs: 60000 }
      );
      if (dl.statusCode !== 200 || !dl.body) {
        sendJson(res, 502, { ok: false, error: `SD download via tunnel failed (HTTP ${dl.statusCode})` });
        return true;
      }
      const baseName = path.basename(sdPath) || `sd_${Date.now()}.bin`;
      const relTarget = path.posix.join('/', localFolder, baseName);
      const absTarget = path.resolve(RECORDINGS_DIR, relTarget.replace(/^\/+/, ''));
      if (!absTarget.startsWith(RECORDINGS_DIR)) {
        sendJson(res, 400, { ok: false, error: 'Invalid target folder' });
        return true;
      }
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      fs.writeFileSync(absTarget, dl.body);
      sendJson(res, 200, { ok: true, path: relTarget, name: baseName, size: dl.body.length });
      return true;
    }
    const espIp = discovery.getState().ip;
    if (!espIp) {
      sendJson(res, 503, { ok: false, error: 'ESP32-CAM not connected' });
      return true;
    }
    const result = await finder.syncFromSd(espIp, sdPath, localFolder);
    sendJson(res, 200, result);
    return true;
  }

  return false;
}

// ============================================================================
// Main HTTP Server
// ============================================================================
const server = http.createServer(async (req, res) => {
  wrapResponseWithCors(res);

  // Handle CORS & Private Network Access preflight on EVERY route
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...CORS_HEADERS,
      'Content-Length': '0',
    });
    res.end();
    return;
  }

  const rawUrl = req.url || '/';
  let url;
  try {
    url = new URL(rawUrl, `http://${BRIDGE_HOST}:${BRIDGE_PORT}`);
  } catch {
    sendJson(res, 400, { ok: false, error: 'Malformed URL' });
    return;
  }

  const { pathname } = url;

  try {
    // 1. Bridge Management Endpoints
    if (req.method === 'GET' && pathname === '/bridge/health') {
      const esp = getEspState();
      syncEspTarget(esp.ip);
      sendJson(res, 200, {
        ok: true,
        bridge_version: BRIDGE_VERSION,
        mac_ip: getMacIp(),
        host: BRIDGE_HOST,
        port: BRIDGE_PORT,
        uptime_s: Math.floor(process.uptime()),
        esp,
        ffmpeg: Boolean(recorder.ffmpegAvailable),
        recordings_dir: RECORDINGS_DIR,
        stream: streamHub.getStats(),
        cache: espReadCache.getStats(),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/bridge/discover') {
      await discovery.discoverNow();
      const esp = getEspState();
      syncEspTarget(esp.ip);
      broadcastEventsSnapshot();
      sendJson(res, 200, {
        ok: Boolean(esp.connected && esp.ip),
        esp,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/bridge/set-ip') {
      const body = await readJsonBody(req);
      const ip = String(body.ip || '').trim();
      if (!ip) {
        sendJson(res, 400, { ok: false, error: 'Missing required "ip" field' });
        return;
      }
      const result = await discovery.setManualIp(ip);
      const esp = getEspState();
      syncEspTarget(esp.ip);
      broadcastEventsSnapshot();
      sendJson(res, result.ok ? 200 : 400, {
        ok: Boolean(result.ok),
        ...(result.error ? { error: result.error } : {}),
        esp,
      });
      return;
    }

    // 2. Shared MJPEG Stream Fan-Out
    if (req.method === 'GET' && pathname === '/esp-stream') {
      res.socket?.setNoDelay(true);
      streamHub.addHttpClient(req, res);
      return;
    }

    // 3. Snapshot with <350ms frame cache
    if (req.method === 'GET' && pathname === '/esp-jpg') {
      const cached = streamHub.getLatestFrame(SNAPSHOT_CACHE_MAX_AGE_MS);
      if (cached) {
        res.writeHead(200, {
          ...CORS_HEADERS,
          'Content-Type': 'image/jpeg',
          'Content-Length': cached.frame.length,
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'X-Frame-Cache': 'hit',
          'X-Frame-Age-Ms': String(cached.ageMs),
        });
        res.end(cached.frame);
        return;
      }

      const jpg = await fetchSnapshotFromEsp(8000);
      res.writeHead(200, {
        ...CORS_HEADERS,
        'Content-Type': 'image/jpeg',
        'Content-Length': jpg.length,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'X-Frame-Cache': 'miss',
        'X-Frame-Age-Ms': '0',
      });
      res.end(jpg);
      return;
    }

    // 4. Transparent Reverse Proxy: ALL /esp/* -> http://<esp-ip>:80/*
    if (pathname === '/esp' || pathname.startsWith('/esp/')) {
      const stripped = rawUrl.replace(/^\/esp(?=\/|\?|$)/, '') || '/';
      const target = stripped.startsWith('?') ? `/${stripped}` : stripped;
      await proxyToEsp(req, res, target);
      return;
    }

    // 5. Local Recorder & Local Finder Routes
    if (pathname.startsWith('/local/record/')) {
      const handled = await handleLocalRecordRoutes(req, res, url);
      if (handled) return;
    }

    if (pathname.startsWith('/local/')) {
      const handled = await handleLocalFinderRoutes(req, res, url);
      if (handled) return;
    }

    // 6. Fallback 404
    sendJson(res, 404, {
      ok: false,
      error: `Route not found: ${req.method} ${pathname}`,
    });
  } catch (err) {
    const status = Number(err?.statusCode) || 500;
    if (!res.headersSent) {
      sendJson(res, status, {
        ok: false,
        error: err?.message || 'Internal bridge error',
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

// ============================================================================
// WebSocket Upgrade Router (/ws/audio & /ws/events)
// ============================================================================
server.on('upgrade', (req, socket, head) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', `http://${BRIDGE_HOST}:${BRIDGE_PORT}`).pathname;
  } catch {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  if (pathname === '/ws/esp-uplink') {
    socket.setNoDelay(true);
    const fullUrl = new URL(req.url || '/', `http://${BRIDGE_HOST}:${BRIDGE_PORT}`);
    const ws = upgradeWebSocket(req, socket, head);
    if (!ws) return;
    tunnel.attachEspWebSocket(ws, fullUrl);
    return;
  }

  if (pathname === '/ws/audio') {
    const ws = upgradeWebSocket(req, socket, head);
    if (!ws) return;
    audioClients.add(ws);

    ws.onMessage = ({ opcode, data }) => {
      if (opcode === 0x02) {
        // Binary uint8 PCM chunk -> WSS Tunnel or direct LAN AudioRelay
        if (!isDirectLanConnected() && tunnel.isEspConnected()) {
          tunnel.pushAudioPcm(data);
        } else {
          audioRelay.pushPcm(data).catch((err) => {
            console.warn('[WS /ws/audio] pushPcm error:', err?.message || err);
          });
        }
      } else if (opcode === 0x01) {
        const text = data.toString('utf8').trim();
        if (text.toUpperCase() === 'STOP') {
          if (!isDirectLanConnected() && tunnel.isEspConnected()) tunnel.stopAudio();
          else audioRelay.stop().catch(() => {});
          return;
        }
        if (text.startsWith('{')) {
          try {
            const msg = JSON.parse(text);
            const cmd = String(msg.cmd || msg.type || msg.action || '').toUpperCase();
            if (cmd === 'STOP') {
              if (!isDirectLanConnected() && tunnel.isEspConnected()) tunnel.stopAudio();
              else audioRelay.stop().catch(() => {});
            } else if (cmd === 'PING') {
              ws.sendJson({ type: 'pong', ts: Date.now() });
            }
          } catch {
            // ignore non-JSON text
          }
        }
      }
    };

    ws.onClose = () => {
      audioClients.delete(ws);
      if (audioClients.size === 0) {
        if (!isDirectLanConnected() && tunnel.isEspConnected()) tunnel.stopAudio();
        else audioRelay.stop().catch(() => {});
      }
    };
    return;
  }

  if (pathname === '/ws/events') {
    const ws = upgradeWebSocket(req, socket, head);
    if (!ws) return;
    eventClients.add(ws);

    // Push immediate state snapshot on connect and kick off telemetry poll if needed
    ws.sendJson(buildEventsPayload());
    if (!lastEspTelemetry && getEspIp()) {
      pollEspTelemetry();
    }

    ws.onMessage = ({ opcode, data }) => {
      if (opcode === 0x01) {
        const text = data.toString('utf8').trim();
        if (text.toLowerCase() === 'ping') {
          ws.sendJson({ type: 'pong', ts: Date.now() });
        } else if (text.startsWith('{')) {
          try {
            const msg = JSON.parse(text);
            if (msg.type === 'ping') {
              ws.sendJson({ type: 'pong', ts: Date.now() });
            }
          } catch {
            // ignore
          }
        }
      }
    };

    ws.onClose = () => {
      eventClients.delete(ws);
    };
    return;
  }

  socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  socket.destroy();
});

// ============================================================================
// Startup & Graceful Shutdown
// ============================================================================
server.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
  console.log(
    `[ESP32-CAM Bridge v${BRIDGE_VERSION}] Listening on http://${BRIDGE_HOST}:${BRIDGE_PORT} ` +
      `(LAN IP: ${getMacIp()}, ffmpeg: ${recorder.ffmpegAvailable ? 'yes' : 'no'})`
  );
  console.log(`[ESP32-CAM Bridge] Target device: ${DEVICE_ID} (${TARGET_MAC})`);
  console.log(`[ESP32-CAM Bridge] Recordings dir: ${RECORDINGS_DIR}`);

  if (process.env.BRIDGE_DISABLE_DISCOVERY !== '1') {
    discovery.start();
  }
  tunnel.start();
  syncEspTarget(getEspIp());
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[ESP32-CAM Bridge] Received ${signal}, shutting down cleanly...`);

  const forceTimer = setTimeout(() => process.exit(1), 3000);
  forceTimer.unref?.();

  clearInterval(eventsInterval);

  for (const ws of eventClients) ws.close(1001, 'Bridge shutting down');
  for (const ws of audioClients) ws.close(1001, 'Bridge shutting down');
  eventClients.clear();
  audioClients.clear();

  streamHub.shutdown();

  try {
    await audioRelay.stop();
    audioRelay.close();
  } catch {
    // ignore
  }

  try {
    await recorder.shutdown();
  } catch {
    // ignore
  }

  try {
    tunnel.stop();
  } catch {
    // ignore
  }

  try {
    discovery.stop();
  } catch {
    // ignore
  }

  server.close(() => {
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

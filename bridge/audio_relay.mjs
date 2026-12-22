import net from 'node:net';
import crypto from 'node:crypto';
import http from 'node:http';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OPCODE_CONT = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_RX_BUFFER_BYTES = 256 * 1024;

function normalizeIp(ip) {
  if (!ip) return null;
  const cleaned = String(ip)
    .trim()
    .replace(/^(https?|wss?):\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
  return cleaned || null;
}

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === 'string') return Buffer.from(input, 'utf8');
  return Buffer.from(input || []);
}

/**
 * Builds a single FIN=1 RFC6455 client-to-server frame (always masked per RFC6455 §5.3).
 */
function buildMaskedFrame(opcode, payloadBuf) {
  const payload = toBuffer(payloadBuf);
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) {
    headerLen = 4;
  } else if (len > 65535) {
    headerLen = 10;
  }

  const maskKey = crypto.randomBytes(4);
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);

  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 65535) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }

  maskKey.copy(frame, headerLen);

  const payloadOffset = headerLen + 4;
  for (let i = 0; i < len; i++) {
    frame[payloadOffset + i] = payload[i] ^ maskKey[i & 3];
  }

  return frame;
}

export class AudioRelay {
  constructor(options = {}) {
    const opts = typeof options === 'string' ? { espIp: options } : (options || {});
    this.espIp = null;
    this.wsPort = opts.wsPort ?? 81;
    this.httpPort = opts.httpPort ?? 80;
    this.wsPath = opts.wsPath || '/ws/audio';
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? 4000;
    this.httpTimeoutMs = opts.httpTimeoutMs ?? 2500;
    this.minReconnectMs = opts.minReconnectMs ?? 500;
    this.maxReconnectMs = opts.maxReconnectMs ?? 5000;

    this.socket = null;
    this.connected = false;
    this.connecting = false;
    this.destroyed = false;

    this._reconnectTimer = null;
    this._reconnectDelayMs = this.minReconnectMs;
    this._handshakeTimer = null;

    this.stats = {
      wsFramesSent: 0,
      httpFallbacks: 0,
      bytesSent: 0,
      reconnects: 0,
      lastError: null,
    };

    if (opts.espIp) {
      this.setEspIp(opts.espIp);
    }
  }

  getStatus() {
    return {
      espIp: this.espIp,
      connected: this.connected,
      connecting: this.connecting,
      wsUrl: this.espIp ? `ws://${this.espIp}:${this.wsPort}${this.wsPath}` : null,
      stats: { ...this.stats },
    };
  }

  setEspIp(ip) {
    const normalized = normalizeIp(ip);
    if (normalized === this.espIp && (this.connected || this.connecting)) {
      return;
    }

    this.espIp = normalized;
    this.destroyed = false;
    this._clearReconnectTimer();
    this._reconnectDelayMs = this.minReconnectMs;
    this._teardownSocket(false);

    if (this.espIp) {
      this.connect();
    }
  }

  connect() {
    if (!this.espIp || this.destroyed || this.connecting || this.connected) {
      return;
    }

    this._clearReconnectTimer();
    this.connecting = true;

    const targetIp = this.espIp;
    const secKey = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto
      .createHash('sha1')
      .update(secKey + WS_GUID)
      .digest('base64');

    const socket = net.createConnection({ host: targetIp, port: this.wsPort });
    this.socket = socket;

    let handshakeDone = false;
    let rxBuf = Buffer.alloc(0);

    const isCurrent = () => this.socket === socket;

    this._handshakeTimer = setTimeout(() => {
      if (!isCurrent() || handshakeDone) return;
      this.stats.lastError = 'WebSocket handshake timeout';
      socket.destroy();
    }, this.handshakeTimeoutMs);

    socket.on('connect', () => {
      if (!isCurrent()) {
        socket.destroy();
        return;
      }
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 10000);

      const reqLines = [
        `GET ${this.wsPath} HTTP/1.1`,
        `Host: ${targetIp}:${this.wsPort}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${secKey}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n');

      socket.write(reqLines);
    });

    socket.on('data', (chunk) => {
      if (!isCurrent()) return;

      rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);

      if (!handshakeDone) {
        const headerEnd = rxBuf.indexOf('\r\n\r\n');
        if (headerEnd === -1) {
          if (rxBuf.length > MAX_HEADER_BYTES) {
            this.stats.lastError = 'WebSocket handshake headers too large';
            socket.destroy();
          }
          return;
        }

        const headerText = rxBuf.subarray(0, headerEnd).toString('latin1');
        rxBuf = rxBuf.subarray(headerEnd + 4);

        const lines = headerText.split('\r\n');
        const statusLine = lines[0] || '';
        const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(statusLine);
        const statusCode = statusMatch ? Number.parseInt(statusMatch[1], 10) : 0;

        const headers = {};
        for (let i = 1; i < lines.length; i++) {
          const idx = lines[i].indexOf(':');
          if (idx > 0) {
            const key = lines[i].slice(0, idx).trim().toLowerCase();
            const val = lines[i].slice(idx + 1).trim();
            headers[key] = val;
          }
        }

        const upgradeOk = String(headers.upgrade || '').toLowerCase() === 'websocket';
        const connOk = String(headers.connection || '').toLowerCase().includes('upgrade');
        const acceptOk = headers['sec-websocket-accept'] === expectedAccept;

        if (statusCode !== 101 || !upgradeOk || !connOk || !acceptOk) {
          this.stats.lastError = `Invalid WS handshake (HTTP ${statusCode})`;
          socket.destroy();
          return;
        }

        handshakeDone = true;
        this._clearHandshakeTimer();
        this.connecting = false;
        this.connected = true;
        this._reconnectDelayMs = this.minReconnectMs;
        this.stats.lastError = null;
      }

      if (rxBuf.length > 0) {
        rxBuf = this._processIncomingFrames(socket, rxBuf);
        if (rxBuf.length > MAX_RX_BUFFER_BYTES) {
          this.stats.lastError = 'WebSocket RX buffer overflow';
          socket.destroy();
        }
      }
    });

    socket.on('error', (err) => {
      if (!isCurrent()) return;
      this.stats.lastError = err.message;
    });

    socket.on('close', () => {
      if (!isCurrent()) return;
      this._clearHandshakeTimer();
      this.socket = null;
      this.connected = false;
      this.connecting = false;

      if (!this.destroyed && this.espIp) {
        this._scheduleReconnect();
      }
    });
  }

  _processIncomingFrames(socket, buf) {
    let offset = 0;

    while (offset + 2 <= buf.length) {
      const b0 = buf[offset];
      const b1 = buf[offset + 1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let headerLen = 2;

      if (payloadLen === 126) {
        if (offset + 4 > buf.length) break;
        payloadLen = buf.readUInt16BE(offset + 2);
        headerLen = 4;
      } else if (payloadLen === 127) {
        if (offset + 10 > buf.length) break;
        const bigLen = buf.readBigUInt64BE(offset + 2);
        if (bigLen > BigInt(MAX_RX_BUFFER_BYTES)) {
          socket.destroy();
          return Buffer.alloc(0);
        }
        payloadLen = Number(bigLen);
        headerLen = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = headerLen + maskLen + payloadLen;
      if (offset + totalFrameLen > buf.length) {
        break;
      }

      const payloadStart = offset + headerLen + maskLen;
      let payload = buf.subarray(payloadStart, payloadStart + payloadLen);

      if (masked) {
        const mask = buf.subarray(offset + headerLen, offset + headerLen + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      }

      offset += totalFrameLen;

      if (opcode === OPCODE_PING) {
        this._sendRawFrame(OPCODE_PONG, payload);
      } else if (opcode === OPCODE_PONG) {
        // Ignore unsolicited Pong frames
      } else if (opcode === OPCODE_CLOSE) {
        this._sendRawFrame(OPCODE_CLOSE, Buffer.alloc(0));
        socket.end();
        return Buffer.alloc(0);
      } else if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY || opcode === OPCODE_CONT) {
        // ESP32 audio WS is primarily Mac -> ESP32; ignore server data frames cleanly.
      }
    }

    return offset === 0 ? buf : buf.subarray(offset);
  }

  _sendRawFrame(opcode, payloadBuf) {
    if (!this.connected || !this.socket || this.socket.destroyed || !this.socket.writable) {
      return false;
    }
    try {
      const frame = buildMaskedFrame(opcode, payloadBuf);
      this.socket.write(frame);
      return true;
    } catch (err) {
      this.stats.lastError = err.message;
      this.socket.destroy();
      return false;
    }
  }

  /**
   * Sends unsigned 8-bit PCM bytes over WS as a masked binary frame.
   * Automatically falls back to `POST http://<espIp>:80/api/audio/pcm` when WS is not open.
   */
  async pushPcm(uint8Buffer) {
    const buf = toBuffer(uint8Buffer);
    if (buf.length === 0) {
      return { ok: false, transport: 'none', bytes: 0, error: 'Empty PCM buffer' };
    }
    if (!this.espIp) {
      return { ok: false, transport: 'none', bytes: 0, error: 'ESP IP not set' };
    }

    if (
      this.connected &&
      this.socket &&
      !this.socket.destroyed &&
      this.socket.writable &&
      this.socket.writableLength < 131072
    ) {
      const sent = this._sendRawFrame(OPCODE_BINARY, buf);
      if (sent) {
        this.stats.wsFramesSent++;
        this.stats.bytesSent += buf.length;
        return { ok: true, transport: 'ws', bytes: buf.length };
      }
    }

    // Ensure background reconnection is active while using HTTP fallback
    if (!this.connected && !this.connecting && !this.destroyed && !this._reconnectTimer) {
      this.connect();
    }

    const res = await this._httpPost('/api/audio/pcm', buf, 'application/octet-stream');
    this.stats.httpFallbacks++;
    if (res.ok) {
      this.stats.bytesSent += buf.length;
    }
    return {
      ok: res.ok,
      transport: 'http',
      status: res.status,
      bytes: buf.length,
      error: res.error,
    };
  }

  /**
   * Sends "STOP" over WebSocket (if open) AND calls `POST http://<espIp>:80/api/audio/stop`.
   */
  async stop() {
    let wsSent = false;
    if (this.connected && this.socket && !this.socket.destroyed && this.socket.writable) {
      wsSent = this._sendRawFrame(OPCODE_TEXT, Buffer.from('STOP', 'utf8'));
    }

    if (!this.espIp) {
      return { ok: wsSent, wsSent, httpOk: false, status: 0, error: 'ESP IP not set' };
    }

    const httpRes = await this._httpPost('/api/audio/stop', Buffer.alloc(0), 'application/json');
    return {
      ok: wsSent || httpRes.ok,
      wsSent,
      httpOk: httpRes.ok,
      status: httpRes.status,
      error: httpRes.error,
    };
  }

  /**
   * Permanently closes the relay and cancels all reconnect/ping timers.
   */
  close() {
    this.destroyed = true;
    this._clearReconnectTimer();
    this._teardownSocket(true);
  }

  _httpPost(reqPath, bodyBuf, contentType) {
    return new Promise((resolve) => {
      if (!this.espIp) {
        resolve({ ok: false, status: 0, error: 'ESP IP not set' });
        return;
      }

      const body = toBuffer(bodyBuf);
      const req = http.request(
        {
          host: this.espIp,
          port: this.httpPort,
          path: reqPath,
          method: 'POST',
          timeout: this.httpTimeoutMs,
          headers: {
            'Content-Type': contentType,
            'Content-Length': body.length,
          },
        },
        (res) => {
          res.resume();
          const ok = res.statusCode >= 200 && res.statusCode < 300;
          resolve({
            ok,
            status: res.statusCode || 0,
            error: ok ? null : `HTTP ${res.statusCode}`,
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error('HTTP request timeout'));
      });

      req.on('error', (err) => {
        this.stats.lastError = err.message;
        resolve({ ok: false, status: 0, error: err.message });
      });

      if (body.length > 0) {
        req.write(body);
      }
      req.end();
    });
  }

  _clearHandshakeTimer() {
    if (this._handshakeTimer) {
      clearTimeout(this._handshakeTimer);
      this._handshakeTimer = null;
    }
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.destroyed || !this.espIp || this._reconnectTimer) {
      return;
    }
    const delay = this._reconnectDelayMs;
    this._reconnectDelayMs = Math.min(this._reconnectDelayMs * 2, this.maxReconnectMs);
    this.stats.reconnects++;

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.connect();
    }, delay);
    this._reconnectTimer.unref?.();
  }

  _teardownSocket(sendCloseFrame) {
    this._clearHandshakeTimer();
    const sock = this.socket;
    this.socket = null;
    const wasConnected = this.connected;
    this.connected = false;
    this.connecting = false;

    if (sock && !sock.destroyed) {
      if (sendCloseFrame && wasConnected && sock.writable) {
        try {
          sock.write(buildMaskedFrame(OPCODE_CLOSE, Buffer.alloc(0)));
          sock.end();
        } catch {
          sock.destroy();
        }
      } else {
        sock.destroy();
      }
    }
  }
}

export default AudioRelay;
